import { Hono } from 'hono';
import { requireAuth } from '../lib/auth.js';
import { newId } from '../lib/ids.js';
import { BadRequest, Forbidden, NotFound, Conflict } from '../lib/errors.js';
import { assertTransition } from '../lib/stateMachine.js';
import { getMatchById } from '../lib/matching.js';
import { getJourneyById, decrementSeats, restoreSeats } from './journeys.js';
import { recordAuditEvent } from '../lib/audit.js';
import { estimateBookingImpact } from '../lib/impact.js';
import { getProfile } from './users.js';
import { notifyUser } from '../lib/notify.js';
import { recordFunnelEvent } from '../lib/funnelEvents.js';
import { finalizePayment } from '../lib/paymentSettlement.js';

export const bookings = new Hono();

function deserialize(row) {
  if (!row) return null;
  return {
    id: row.id,
    journeyId: row.journey_id,
    passengerId: row.passenger_id,
    matchId: row.match_id,
    seats: row.seats,
    totalPrice: row.total_price,
    currency: row.currency,
    status: row.status,
    statusHistory: JSON.parse(row.status_history_json),
    impact: JSON.parse(row.impact_json || '{}'),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

async function getBookingById(db, id) {
  return deserialize(await db.prepare('SELECT * FROM bookings WHERE id = ?').bind(id).first());
}

async function transitionBooking(db, id, nextStatus) {
  const booking = await getBookingById(db, id);
  if (!booking) return null;
  assertTransition(booking.status, nextStatus);

  const history = [...booking.statusHistory, { status: nextStatus, at: new Date().toISOString() }];
  await db
    .prepare('UPDATE bookings SET status = ?, status_history_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
    .bind(nextStatus, JSON.stringify(history), id)
    .run();
  return getBookingById(db, id);
}

bookings.post('/', requireAuth, async (c) => {
  const db = c.env.DB;
  const authUser = c.get('user');
  const body = await c.req.json().catch(() => ({}));
  const { journeyId, matchId, seats = 1 } = body;
  if (!journeyId) throw BadRequest('journeyId is required');
  if (!Number.isInteger(seats) || seats < 1) throw BadRequest('seats must be a positive integer');

  const journey = await getJourneyById(db, journeyId);
  if (!journey) throw NotFound('Journey not found');
  if (journey.type !== 'offer') throw BadRequest('Bookings can only be made against offered journeys');
  if (journey.ownerId === authUser.id) throw BadRequest('You cannot book your own journey');
  if (journey.seatsAvailable < seats) throw Conflict('Not enough seats available');

  let match = null;
  if (matchId) {
    match = await getMatchById(db, matchId);
    if (!match) throw NotFound('Match not found');
    if (match.requestJourney.ownerId !== authUser.id) throw Forbidden('This match does not belong to you');
  }

  // Funnel instrumentation: "first booking made" is a one-time milestone —
  // checked before the insert so the count reflects bookings this
  // passenger had *before* this one.
  const priorBookingCount = await db.prepare('SELECT COUNT(*) AS n FROM bookings WHERE passenger_id = ?').bind(authUser.id).first();
  const isFirstBooking = (priorBookingCount?.n || 0) === 0;

  const id = newId('booking');
  const totalPrice = Number((journey.pricePerSeat * seats).toFixed(2));
  const initialStatus = match ? 'MATCHED' : 'REQUESTED';
  await db
    .prepare(
      `INSERT INTO bookings (id, journey_id, passenger_id, match_id, seats, total_price, currency, status, status_history_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(id, journeyId, authUser.id, matchId || null, seats, totalPrice, journey.currency, initialStatus, JSON.stringify([{ status: initialStatus, at: new Date().toISOString() }]))
    .run();

  if (isFirstBooking) {
    await recordFunnelEvent(db, { eventType: 'first_booking_made', userId: authUser.id });
  }

  const booking = await getBookingById(db, id);

  await recordAuditEvent(db, {
    actorId: authUser.id,
    eventType: 'booking.created',
    entityType: 'booking',
    entityId: booking.id,
    metadata: { journeyId, seats, status: booking.status },
  });

  await notifyUser(db, c.env, journey.ownerId);

  return c.json({ booking }, 201);
});

bookings.get('/mine', requireAuth, async (c) => {
  const db = c.env.DB;
  const authUser = c.get('user');
  const { results } = await db
    .prepare(
      `SELECT b.* FROM bookings b
       LEFT JOIN journeys j ON j.id = b.journey_id
       WHERE b.passenger_id = ? OR j.owner_id = ?
       ORDER BY b.created_at DESC`
    )
    .bind(authUser.id, authUser.id)
    .all();
  return c.json({ bookings: results.map(deserialize) });
});

bookings.get('/:id', requireAuth, async (c) => {
  const db = c.env.DB;
  const authUser = c.get('user');
  const booking = await getBookingById(db, c.req.param('id'));
  if (!booking) throw NotFound('Booking not found');
  const journey = await getJourneyById(db, booking.journeyId);
  if (booking.passengerId !== authUser.id && journey.ownerId !== authUser.id) {
    throw Forbidden('You do not have access to this booking');
  }
  // Once a booking exists, both parties are past the point of matching and
  // into actually settling up — showing each other's preferred payment
  // method here lets them coordinate (e.g. know upfront a driver is
  // cash-only) instead of discovering it mid-trip.
  const driverProfile = await getProfile(db, journey.ownerId);
  const passengerProfile = await getProfile(db, booking.passengerId);
  return c.json({
    booking,
    journey,
    driverPaymentMethod: driverProfile?.preferences?.payment_method || null,
    passengerPaymentMethod: passengerProfile?.preferences?.payment_method || null,
  });
});

function transitionRoute(nextStatus, { requireOwner = false, requirePassenger = false, seatEffect = null, notify = null } = {}) {
  return async (c) => {
    const db = c.env.DB;
    const authUser = c.get('user');
    const booking = await getBookingById(db, c.req.param('id'));
    if (!booking) throw NotFound('Booking not found');
    const journey = await getJourneyById(db, booking.journeyId);

    if (requireOwner && journey.ownerId !== authUser.id) throw Forbidden('Only the journey owner can do this');
    if (requirePassenger && booking.passengerId !== authUser.id) throw Forbidden('Only the passenger can do this');
    if (!requireOwner && !requirePassenger && booking.passengerId !== authUser.id && journey.ownerId !== authUser.id) {
      throw Forbidden('You do not have access to this booking');
    }

    // Reserve the seats (atomically, in SQL) before changing the booking's
    // status, so a losing request in a race between two concurrent
    // confirmations fails here with no state changed, instead of leaving a
    // booking marked CONFIRMED with no seat actually held for it.
    if (seatEffect === 'decrement') await decrementSeats(db, journey.id, booking.seats);

    let updated;
    try {
      updated = await transitionBooking(db, c.req.param('id'), nextStatus);
    } catch (err) {
      throw BadRequest(err.message);
    }

    if (seatEffect === 'restore' && ['BOOKING_REQUESTED', 'CONFIRMED', 'IN_PROGRESS'].includes(booking.status)) {
      await restoreSeats(db, journey.id, booking.seats);
    }

    if (nextStatus === 'COMPLETED') {
      const impact = estimateBookingImpact({
        origin: journey.origin,
        destination: journey.destination,
        seats: booking.seats,
        vehicleType: journey.vehicleType,
      });
      await db.prepare('UPDATE bookings SET impact_json = ? WHERE id = ?').bind(JSON.stringify(impact), booking.id).run();
      updated = await getBookingById(db, booking.id);

      // "booking_completed" tracks a repeatable funnel step (every
      // completion, not just the passenger's first) — fired here rather
      // than relying on a frontend call after the "complete trip" button,
      // which is simpler and can't be silently missed.
      await recordFunnelEvent(db, { eventType: 'booking_completed', userId: booking.passengerId });
    }

    await recordAuditEvent(db, {
      actorId: authUser.id,
      eventType: 'booking.status_changed',
      entityType: 'booking',
      entityId: booking.id,
      metadata: { from: booking.status, to: nextStatus },
    });

    if (notify) await notifyUser(db, c.env, notify(booking, journey));

    return c.json({ booking: updated });
  };
}

bookings.post('/:id/request', requireAuth, transitionRoute('BOOKING_REQUESTED', { requirePassenger: true, seatEffect: 'decrement', notify: (booking, journey) => journey.ownerId }));
bookings.post('/:id/confirm', requireAuth, transitionRoute('CONFIRMED', { requireOwner: true, notify: (booking) => booking.passengerId }));
bookings.post('/:id/start', requireAuth, transitionRoute('IN_PROGRESS', {}));
bookings.post('/:id/complete', requireAuth, transitionRoute('COMPLETED', {}));
bookings.post('/:id/cancel', requireAuth, transitionRoute('CANCELLED', { seatEffect: 'restore' }));

// Passenger's "Everything is OK" — settles this booking's payment(s) right
// away instead of waiting out the confirmation window (see
// lib/paymentSettlement.js). Only the passenger can do this (it's their
// confirmation to give), and only once the ride is actually COMPLETED.
// Settling a payment already settled, or one frozen by an open dispute, is
// a harmless no-op — finalizePayment only ever moves a 'pending' row.
bookings.post('/:id/confirm-completion', requireAuth, async (c) => {
  const db = c.env.DB;
  const authUser = c.get('user');
  const booking = await getBookingById(db, c.req.param('id'));
  if (!booking) throw NotFound('Booking not found');
  if (booking.passengerId !== authUser.id) throw Forbidden('Only the passenger can confirm this booking');
  if (booking.status !== 'COMPLETED') throw BadRequest('This booking is not completed yet');

  const { results } = await db.prepare('SELECT id FROM payments WHERE booking_id = ?').bind(booking.id).all();
  let settled = 0;
  for (const row of results) {
    if (await finalizePayment(db, c.env, row.id, 'passenger_confirm')) settled += 1;
  }

  await recordAuditEvent(db, {
    actorId: authUser.id,
    eventType: 'booking.completion_confirmed',
    entityType: 'booking',
    entityId: booking.id,
    metadata: { paymentsSettled: settled },
  });

  return c.json({ booking, paymentsSettled: settled });
});

export { getBookingById };
