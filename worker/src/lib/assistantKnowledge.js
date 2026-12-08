// The single source of truth for what the Genesis assistant knows about the
// product. Every fact here is copied from a page users can already read
// (Landing FAQ, Trust & Safety, Driver Pro, API docs) or from the code that
// enforces it. When a policy changes, change it here — both the AI prompt and
// the rule-based fallback read from this file, so they can never disagree.

export const PLATFORM_FACTS = `
WHAT GENESIS IS
- RideShare Genesis ("Genesis") is a seat-sharing platform piloting in Kenya (targeting Nairobi, Mombasa, Kisumu).
- Drivers already making a trip (matatu/PSV, shuttle, airport/taxi, or private car) post their route, departure time, seats and their own fare. Riders going the same way find the journey and book a seat ahead.
- It is NOT ride-hailing: Genesis does not send a private car to you. You book a seat with a driver who is already going your way.
- Riders see the fare in Kenyan shillings (KES) before booking. The driver sets the fare — Genesis does not set or estimate prices.
- Riders can also post a "request" (a journey they need) so drivers can find them. The Browse page lists all active offers and requests.
- Website: https://ridesharegenesis.app — installable as an app ("📲 Install app" on the home page; on iPhone use Safari → Share → Add to Home Screen).

MONEY FOR DRIVERS
- Free to join, free to post. Drivers keep 90% of every fare (95% with Pro Driver).
- First 5 completed rides OR first 7 days (whichever comes first) are commission-free.
- After that, the 10% commission (5% with Pro Driver) is deducted from the driver's prepaid Genesis balance for each completed ride — NOT taken from the cash in the driver's hand. Drivers top up from the Balance page. If the balance goes too negative, posting new trips pauses until they top up.
- The commission rate is fixed at the moment of payment and never changes retroactively.
- Pro Driver is a prepaid plan (nothing auto-renews) that lowers commission to 5%. Launch plans: Monthly KES 500, Yearly KES 5,000 (current prices are on the Driver Pro page).
- Example: on a KES 1,000 fare the driver keeps KES 900 and KES 100 commission comes off their balance (Pro: keeps 950, KES 50 commission).

PAYMENTS FOR RIDERS
- Cash (paid to the driver) is the only payment method live for real bookings today.
- Card (Stripe) is built but in test mode — no real card is charged yet. M-Pesa (Safaricom Daraja) is built but not yet switched on in production. Both are "coming soon".
- Genesis never holds riders' or drivers' money as a wallet balance; there is no in-app wallet or person-to-person transfer.
- Disagreement about a charge, fare, no-show, damage or conduct: open the booking and use the "Dispute" button (next to Message). An admin reviews it and can issue a refund where that applies. Track it under "My Disputes".

BOOKING FLOW
- Find a Journey (enter pick-up, drop-off, time) → see matches, each with a plain-language "Why this match?" explanation → book a seat → message the driver to agree the exact pick-up point → travel.
- Booking states: REQUESTED → MATCHED → BOOKING_REQUESTED → CONFIRMED → IN_PROGRESS → COMPLETED. Either side can cancel before the trip starts; seats are released automatically. Your own posted journeys can be cancelled from their Journey Details page. Everything is listed under "My Journeys".
- Each booking has its own real-time message thread (open the booking → Message).
- No-shows: report from the booking thread as a dispute. There is no formal no-show fee/penalty policy yet.

MATCHING ("DECISION DNA")
- Matches are scored transparently on proximity, timing, price fit, preference alignment, driver reliability (from real completed-trip history) and environmental fit.
- Users can tune how much each factor matters in their Profile ("Decision DNA" weights) and set ride preferences: chattiness, music, smoking, pets, luggage.
- Every match card has "Why this match?" showing the exact breakdown — never a black box.
- There are no user star ratings yet; reliability comes from actual trip history.

SAFETY & TRUST
- Safety Centre (main menu): one-tap SOS that logs an incident instantly and can alert a trusted contact, plus incident reporting. Every journey step is logged in an audit trail.
- In a real emergency in Kenya call 999 or 112 (police/ambulance) — Genesis SOS does not replace emergency services.
- "Verified Driver" badge: an admin has reviewed the driver's licence and insurance (required) and vehicle registration (optional), submitted as photos. It is not yet an independent government/insurer database check. Posting a journey does not currently require verification.
- Legal status: Genesis has not yet completed Kenyan business registration or an independent legal opinion on whether it is carpooling or regulated e-hailing. Drivers are responsible for holding a valid licence and insurance. Full details on the Trust & Safety page.
- Privacy: passwords are hashed; sensitive actions are audit-logged; the assistant only sees the user's own Decision DNA weights, never bookings or payments.

ACCOUNT & SUPPORT
- Forgot password: "Forgot password?" on the login page emails a reset link.
- Account deletion: available via the Data Deletion page, or message the team.
- Support: WhatsApp link in every page footer; Feedback button on every page (no login needed). Founder contact: founder@ridesharegenesis.app.
- Share Genesis: "🔗 Share Genesis" on the home page opens the share sheet.
- Swahili is supported on the site.

HONEST LIMITS
- Genesis is a new pilot; rider and driver numbers are still growing. Do not invent numbers of users, routes, prices or dates.
`.trim();

// Pre-written answers to the questions on the landing page, reused by the
// rule-based fallback so its wording matches the site exactly.
export const FAQ = {
  riders_in_area:
    'Genesis is a new platform piloting in Kenya, and the rider base is growing. The quickest way to see real demand near you is the Browse page — it lists every active ride request and offer right now.',
  legality:
    "Genesis has not yet completed Kenyan business registration or an independent legal opinion on whether it operates as carpooling or regulated e-hailing. You're responsible for holding a valid licence and insurance for your vehicle. The Trust & Safety page has the full, honest picture.",
  driver_pay:
    "You're not charged per ride on the spot. Your first 5 rides (or first 7 days, whichever comes first) are commission-free. After that, 10% (5% with Pro Driver) is deducted from your prepaid Genesis balance for each completed ride — not from the cash in your hand. Top up any time from the Balance page; if your balance goes too negative, posting new trips pauses until you top up.",
  no_show:
    "Either side can cancel a booking before the trip starts, and the seat is released automatically. A no-show can be reported from the booking thread as a dispute for Genesis to review. There isn't a formal no-show fee yet.",
  why_genesis:
    'You set your own fare and keep 90% (95% with Pro Driver) — more than typical ride-hailing. Riders book ahead, so you know who is coming before you leave. A Verified Driver badge helps you stand out, and it is free to join and free to post.',
};
