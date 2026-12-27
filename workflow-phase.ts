// A rejected review consumes an implementation, but keeps the plan open.
export function maintenanceState(
  planCount: number,
  implementationCount: number,
  reviews: readonly { lgtm: boolean }[],
) {
  const completedTasks = reviews.filter((review) => review.lgtm).length;
  if (implementationCount > reviews.length) return { phase: 'review', completedTasks };
  return { phase: planCount > completedTasks ? 'implement' : 'plan', completedTasks };
}
