# Product

## Register

product

## Users

UrbanFix serves two roles with equal weight, and design decisions should hold for both:

- **Homeowners** booking real work for their home (repairs, renovations, plumbing, electrical, etc.). Mostly mobile, often non-technical, looking for trust signals before committing. They want to know who is showing up, when, and what it will cost.
- **Contractors**, mostly self-employed tradespeople, working from phones and tablets, frequently on a jobsite with limited hands and dirty fingers. They live in the leads queue and the messages thread. They want fast triage of who's worth quoting, clear urgency, and minimal typing.

Both sides distrust the category by default (too many marketplaces have burned them with spammy leads, missed appointments, or hidden fees). Earn trust through clarity and follow-through.

## Product Purpose

UrbanFix is a two-sided marketplace that connects homeowners with local contractors for home repair and improvement. The product exists to make the messy parts of that relationship: matching, scheduling, communicating, sharing receipts and documents safe and accountable on-platform, so neither side has to fall back to texting and Venmo with a stranger.

Success looks like: a homeowner posts a job, a contractor accepts it, they message and schedule a meeting without ever needing to swap phone numbers, the job gets done, and the receipts and permits sit in a shared folder both can pull up six months later.

## Brand Personality

Bold consumer marketplace, with craft. Confident, friendly, get-it-done. Big imagery and a saturated brand color carry identity, but the surfaces stay legible and grown-up: this is real work for real homes, not a delivery app. Three words: **honest, warm, decisive.**

Voice is direct and human. We say "Schedule a meeting", not "Initiate calendar coordination". We say "Block phone numbers in messages" to the homeowner as "Keep contact details on-platform until you've met". We never sound like enterprise software.

## Anti-references

Things UrbanFix should NOT look or feel like:

- **Craigslist, old Angi, Yelp's services tab.** Cluttered link soup, low-trust, no hierarchy, no sense that anyone curated the experience.
- **Generic SaaS dashboards** with cream backgrounds, indigo accents, identical rounded card grids, and hero metrics. Wrong audience: contractors don't want a Notion clone, homeowners don't want a CRM.
- **ServiceTitan / Jobber's heavier enterprise screens.** Dense, gridded, built for back-office dispatchers; we serve the contractor in the truck.
- **Toy-like delivery apps.** Big bouncy buttons and cartoon illustrations belittle the work.

## Design Principles

1. **On-platform first.** Every off-platform shortcut, sharing a phone number in chat, paying outside the system, scheduling on a side channel, is a product failure. The UI should always make the on-platform path the obvious one.
2. **Urgency is information, not decoration.** "How soon do you need this?" is the single most important signal for a contractor scanning leads. Surface it loudly; never bury it in a meta row.
3. **Two-sided clarity.** Both parties should always know whose turn it is to act: who proposed the meeting, who needs to accept, who uploaded the receipt, when. Pending states are explicit.
4. **Glove-friendly.** Tap targets, contrast, and copy assume a contractor reading the screen at arm's length with one thumb. Mobile is not the small version of desktop; it is the canonical surface.
5. **Trust by accountability.** Receipts, documents, message history, uploader names, and timestamps are first-class UI, not buried in a settings menu. The product earns trust by remembering things both parties forget.

## Accessibility & Inclusion

- **WCAG 2.1 AA** as the floor for color contrast, focus visibility, and keyboard navigation.
- **Mobile-first, glove-friendly.** Minimum 44x44px tap targets for primary actions; 48px+ for anything destructive or one-shot (accept lead, schedule meeting, upload receipt). Spacing between adjacent targets honored.
- **Outdoor contrast.** Body text and primary CTAs must remain legible in direct sunlight, biasing color choices toward higher L\* contrast than typical indoor SaaS.
- **Reduced motion respected.** Honor `prefers-reduced-motion`; never gate state changes behind animation.
- **Plain language.** Copy assumed to be read by non-native English speakers and people in a hurry; no jargon, no marketing-speak in product surfaces.
