/**
 * One-shot intent for which onboarding screen to open next — used by flows
 * that route INTO onboarding (e.g. the guest delete-protection modal's
 * "Back up with Google"). Consumed on first read so the choice only applies to
 * the immediate transition. "signin" is the old Ritmo account's screen.
 */
export type OnboardingIntent = "choose" | "signin" | null;

let intent: OnboardingIntent = null;

export function setOnboardingIntent(screen: Exclude<OnboardingIntent, null>): void {
  intent = screen;
}

export function takeOnboardingIntent(): OnboardingIntent {
  const value = intent;
  intent = null;
  return value;
}
