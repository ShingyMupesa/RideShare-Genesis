import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { asyncHandler, BadRequest, Forbidden, NotFound, Conflict } from '../utils/errors.js';
import * as Bookings from './repository.js';
import * as Journeys from '../journeys/repository.js';
import { getProfile } from '../users/repository.js';
import { getMatchById } from '../matching/engine.js';
import { recordAuditEvent } from '../governance/auditLog.js';
import { estimateBookingImpact } from '../utils/impact.js';
import { notifyUser } from '../push/notify.js';
import { db } from '../db/connection.js';
import { recordFunnelEvent } from '../tracking/funnelEvents.js';
import * as Payments from '../payments/repository.js';
import { finalizePayment } from '../payments/settlement.js';

export const router = Router();

router.post(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { journeyId, matchId, seats = 1 } = req.body || {};
    if (!journeyId) throw BadRequest('journeyId is required');
    if (!Number.isInteger(seats) || seats < 1) throw BadRequest('seats must be a positive integer');

    const journey = Journeys.getJourneyById(journeyId);
    if (!journey) throw NotFound('Journey not found');
    if (journey.type !== 'offer') throw BadRequest('Bookings can only be made against offered journeys');
    if (journey.ownerId === req.user.id) throw BadRequest('You cannot book your own journey');
    if (journey.seatsAvailable < seats) throw Conflict('Not enough seats available');

    let match = null;
    if (matchId) {
      match = getMatchById(matchId);
      if (!match) throw NotFound('Match not found');
      if (match.requestJourney.ownerId !== req.user.id) throw Forbidden('This match does not belong to you');
    }

    // Funnel instrumentation: "first booking made" is a one-time milestone
    // — checked before the insert so the count reflects bookings this
    // passenger had *before* this one.
    const { n: priorBookingCount } = db.prepare('SELECT COUNT(*) AS n FROM bookings WHERE passenger_id = ?').get(req.user.id);
    const isFirstBooking = priorBookingCount === 0;

    const booking = Bookings.createBooking({
      journeyId,
      passengerId: req.user.id,
      matchId: matchId || null,
      seats,
      totalPrice: Number((journey.pricePerSeat * seats).toFixed(2)),
      currency: journey.currency,
      initialStatus: match ? 'MATCHED' : 'REQUESTED',
    });

    if (isFirstBooking) {
      recordFunnelEvent({ eventType: 'first_booking_made', userId: req.user.id });
    }

    recordAuditEvent({
      actorId: req.user.id,
      eventType: 'booking.created',
      entityType: 'booking',
      entityId: booking.id,
      metadata: { journeyId, seats, status: booking.status },
    });

    await notifyUser(journey.ownerId);
    res.status(201).json({ booking });
  })
);

router.get(
  '/mine',
  requireAuth,
  asyncHandler(async (req, res) => {
    const bookings = Bookings.listBookingsForUser(req.user.id);
    res.json({ bookings });
  })
);

router.get(
  '/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const booking = Bookings.getBookingById(req.params.id);
    if (!booking) throw NotFound('Booking not found');
    const journey = Journeys.getJourneyById(booking.journeyId);
    if (booking.passengerId !== req.user.id && journey.ownerId !== req.user.id) {
      throw Forbidden('You do not have access to this booking');
    }
    // Once a booking exists, both parties are past the point of matching and
    // into actually settling up — showing each other's preferred payment
    // method here lets them coordinate (e.g. know upfront a driver is
    // cash-only) instead of discovering it mid-trip.
    const driverProfile = getProfile(journey.ownerId);
    const passengerProfile = getProfile(booking.passengerId);
    res.json({
      booking,
      journey,
      driverPaymentMethod: driverProfile?.preferences?.payment_method || null,
      passengerPaymentMethod: passengerProfile?.preferences?.payment_method || null,
    });
  })
);

function transitionHandler(nextStatus, { requireOwner = false, requirePassenger = false, seatEffect = null, notify = null } = {}) {
  return asyncHandler(async (req, res) => {
    const booking = Bookings.getBookingById(req.params.id);
    if (!booking) throw NotFound('Booking not found');
    const journey = Journeys.getJourneyById(booking.journeyId);

    if (requireOwner && journey.ownerId !== req.user.id) throw Forbidden('Only the journey owner can do this');
    if (requirePassenger && booking.passengerId !== req.user.id) throw Forbidden('Only the passenger can do this');
    if (!requireOwner && !requirePassenger && booking.passengerId !== req.user.id && journey.ownerId !== req.user.id) {
      throw Forbidden('You do not have access to this booking');
    }

    if (seatEffect === 'decrement' && journey.seatsAvailable < booking.seats) {
      throw Conflict('Not enough seats available to confirm this booking');
    }

    let updated;
    try {
      updated = Bookings.transitionBooking(req.params.id, nextStatus);
    } catch (err) {
      throw BadRequest(err.message);
    }

    if (seatEffect === 'decrement') Journeys.decrementSeats(journey.id, booking.seats);
    if (seatEffect === 'restore' && ['BOOKING_REQUESTED', 'CONFIRMED', 'IN_PROGRESS'].includes(booking.status)) {
      Journeys.restoreSeats(journey.id, booking.seats);
    }

    if (nextStatus === 'COMPLETED') {
      const impact = estimateBookingImpact({
        origin: journey.origin,
        destination: journey.destination,
        seats: booking.seats,
        vehicleType: journey.vehicleType,
      });
      updated = Bookings.setBookingImpact(booking.id, impact);

      // "booking_completed" tracks a repeatable funnel step (every
      // completion, not just the passenger's first).
      recordFunnelEvent({ eventType: 'booking_completed', userId: booking.passengerId });
    }

    recordAuditEvent({
      actorId: req.user.id,
      eventType: 'booking.status_changed',
      entityType: 'booking',
      entityId: booking.id,
      metadata: { from: booking.status, to: nextStatus },
    });

    if (notify) await notifyUser(notify(booking, journey));

    res.json({ booking: updated });
  });
}

// Passenger confirms intent to proceed; seats are reserved at this point.
router.post(
  '/:id/request',
  requireAuth,
  transitionHandler('BOOKING_REQUESTED', { requirePassenger: true, seatEffect: 'decrement', notify: (_booking, journey) => journey.ownerId })
);

// Journey owner (driver) confirms the booking.
router.post(
  '/:id/confirm',
  requireAuth,
  transitionHandler('CONFIRMED', { requireOwner: true, notify: (booking) => booking.passengerId })
);

// Trip begins.
router.post('/:id/start', requireAuth, transitionHandler('IN_PROGRESS', {}));

// Trip ends.
router.post('/:id/complete', requireAuth, transitionHandler('COMPLETED', {}));

// Passenger's "Everything is OK" — settles this booking's payment(s) right
// away instead of waiting out the confirmation window (see
// payments/settlement.js). Only the passenger can do this (it's their
// confirmation to give), and only once the ride is actually COMPLETED.
// Settling a payment already settled, or one frozen by an open dispute, is
// a harmless no-op — finalizePayment only ever moves a 'pending' row.
router.post(
  '/:id/confirm-completion',
  requireAuth,
  asyncHandler(async (req, res) => {
    const booking = Bookings.getBookingById(req.params.id);
    if (!booking) throw NotFound('Booking not found');
    if (booking.passengerId !== req.user.id) throw Forbidden('Only the passenger can confirm this booking');
    if (booking.status !== 'COMPLETED') throw BadRequest('This booking is not completed yet');

    const settled = Payments.listPaymentsForBooking(booking.id)
      .map((p) => finalizePayment(p.id, 'passenger_confirm'))
      .filter(Boolean);

    recordAuditEvent({
      actorId: req.user.id,
      eventType: 'booking.completion_confirmed',
      entityType: 'booking',
      entityId: booking.id,
      metadata: { paymentsSettled: settled.length },
    });

    res.json({ booking, paymentsSettled: settled.length });
  })
);

// Cancellable by either party from any non-terminal state.
router.post('/:id/cancel', requireAuth, transitionHandler('CANCELLED', { seatEffect: 'restore' }));
