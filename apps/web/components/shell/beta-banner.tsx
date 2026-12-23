/**
 * Polish-31.0.82 FIX 7: BETA / Telegram bug-report banner deleted.
 * Pre-launch state; the disclaimer added noise without giving the
 * operator anywhere real to send a bug report. Launch-ready wording
 * lands once the broader voice pass is in. The component renders
 * nothing so callers don't have to be touched.
 */
interface Props {
  className?: string;
}

export function BetaBanner(_: Props) {
  void _;
  return null;
}
