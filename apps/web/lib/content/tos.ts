/**
 * ToS content. Single source rendered at /legal/tos (public, read-only)
 * AND /onboarding/tos (gated, with checkbox). Bump TOS_VERSION in
 * @mbb/shared when this changes.
 *
 * Tone: operator-honest, plain English where possible. Real legal review
 * happens before paid tiers (Phase 8). Until then we surface the
 * "platform v1, counsel review pending" disclosure on both pages.
 */

export interface TosSection {
  heading: string;
  body: string[];
}

export const TOS_SECTIONS: TosSection[] = [
  {
    heading: 'What this platform does',
    body: [
      'Ads Bot is operated by CLICKING SRL ("we," "us," "the operator"). It automates Meta ad creative generation, launch, kill, and scale on behalf of customers running paid acquisition campaigns. You provide your own Meta Business Manager and connect the AI providers the platform uses. We orchestrate the API calls and apply your kill/scale rules.',
    ],
  },
  {
    heading: 'How you connect your Meta account',
    body: [
      "We don't ask for your Facebook password and we don't take ownership of your Meta accounts. The primary flow is Facebook Login for Business: you click Connect with Facebook on the Settings → Connections page, Meta shows the standard consent screen for the scopes our app requests (ads_management, ads_read, business_management, pages_show_list, pages_read_engagement), and Meta returns a Business Integration System User token issued under the Ads Bot Meta app. We store that token encrypted and use it to make Marketing API calls on your behalf — nothing more. Revoke it at any time from Meta Business Settings → Business Integrations → Ads Bot; the platform treats the revoke as an immediate disconnect and stops all automation.",
      'During Meta App Review, operator-allowlisted accounts may connect via a user-access-token flow (Facebook Login with an identical scope set) instead of Business Integration. The token is still issued under the Ads Bot Meta app and stored encrypted exactly the same way.',
      'Historical note: earlier releases supported manual token paste (bring-your-own-token, with the customer creating their own Meta Developer App). That path remains only as an administrator-only fallback for operator troubleshooting; new customer connections flow through Facebook Login for Business.',
    ],
  },
  {
    heading: 'Meta enforcement risk is real and the risk is yours',
    body: [
      'Meta aggressively enforces its Unacceptable Business Practices (UBP) policy in MMO, biz-opp, finance, crypto, supplements, and other "high-risk" verticals. Enforcement is not consistent, not transparent, and not appealable in any meaningful way for most operators. Cascading suspensions are real: a flagged ad on one ad account can lead to BM-level restrictions, payment method bans, and personal Facebook account holds.',
      "We build the platform with anti-ban guardrails (sequential API calls, conservative rate limits, suspicious-activity auto-pause, dry-run mode, pre-launch compliance checks). These reduce risk. They do not eliminate it. If you run aggressive verticals on a personal-tied Business Manager, your personal Facebook account is on the line - that is true with or without our platform, but it's especially worth saying out loud here.",
      'Our recommendation, particularly for MMO/biz-opp/finance: use a fresh agency Business Manager with separation from your personal accounts. We are not currently affiliated with any agency BM provider; we expect to add a referral integration in a future phase and will disclose any compensation we receive from those referrals.',
    ],
  },
  {
    heading: 'Indemnification',
    body: [
      "You indemnify and hold harmless Ads Bot, its operators, and its successors against any claims, damages, fines, or losses arising from: (a) the content of your ads, (b) your use of Meta's platforms in violation of Meta's policies, (c) the suspension, restriction, or banning of your Meta accounts, (d) regulatory action (FTC, state AGs, foreign equivalents) related to your offers, (e) chargebacks, refunds, or disputes from end-customers of your ads, (f) any third-party intellectual property claims relating to creative you upload or generate.",
    ],
  },
  {
    heading: 'Limitation of liability',
    body: [
      'Our total liability to you, in any 12-month window, is capped at the greater of (a) the fees you have paid the platform in the 30 days preceding the claim, or (b) one hundred US dollars ($100). The MVP is free, so during the MVP this means $100. We do not warrant that the platform, the Meta API, or any third-party AI UGC provider will be available, error-free, or compliant with any specific Meta policy at any given time.',
    ],
  },
  {
    heading: 'No warranty on Meta API or AI provider availability',
    body: [
      "Meta changes its Marketing API on a quarterly basis and occasionally without notice. The AI providers the platform uses change pricing, models, and rate limits at their own discretion. The platform may experience reduced functionality, broken features, or temporary outages as a result. We will work to keep things working but we cannot guarantee any specific provider's behavior at any specific time.",
    ],
  },
  {
    heading: 'Our right to suspend your account',
    body: [
      "We may suspend your access to the platform (temporarily or permanently) if your usage causes Meta API rate limit violations, appears to violate Meta's policies in ways that put other customers at risk, or otherwise indicates the platform is being used for purposes other than legitimate paid acquisition automation. We will notify you over Telegram and email if we do this and explain why.",
    ],
  },
  {
    heading: 'Disclosure: future referral compensation',
    body: [
      'We may, in a future phase, integrate with agency Business Manager providers and receive referral compensation when customers we refer sign up with them. When that integration ships, we will disclose the relationship clearly on the relevant onboarding step (per FTC guidance on affiliate relationships). No such relationships exist as of this version.',
    ],
  },
  {
    heading: 'Changes to these terms',
    body: [
      'We will bump the version date at the top when meaningful changes are made and require re-acceptance from existing users. You will see this re-acceptance flow on your next login after a bump.',
    ],
  },
  {
    heading: 'Contact',
    body: [
      'Contact CLICKING SRL at denis@clicking.gg for questions about these terms, support, or any other matter related to Ads Bot.',
    ],
  },
];

export const TOS_DISCLOSURE_BANNER = '';
