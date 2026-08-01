export const STATUS_AGE = { normal: 45_000, delayed: 180_000 };

export function statusOf(ts) {
  const age = Date.now() - new Date(ts).getTime();
  if (age <= STATUS_AGE.normal) return 'normal';
  if (age <= STATUS_AGE.delayed) return 'retard';
  return 'coupure';
}
