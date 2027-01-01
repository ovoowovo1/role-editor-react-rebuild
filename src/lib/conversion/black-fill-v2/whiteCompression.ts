// Slow down pruning as the budget approaches. Keep a constant-size
// relaxation pass between cuts so neighbours can expand into new gaps.
export function compressionStages(n: number, budget: number, royal: boolean, repair: boolean) {
  const coarse = royal ? 12 : 24,
    medium = royal ? 8 : 16,
    fine = royal ? 6 : 12;
  const stages = [[n, repair ? 360 : 850, repair ? 0.016 : 0.04, coarse, repair ? 2 : 0.3]];
  let count = n;
  for (const goal of [1500, 1100, 850, 680, 570, budget]) {
    if (goal >= count || goal < budget) continue;
    const fraction = (count - goal) / count;
    const stride = goal > 1000 ? coarse : medium;
    const rate = goal > 850 ? 0.024 : 0.016;
    const penalty = goal > 850 ? 1 : goal > 600 ? 2 : 4;
    stages.push([goal, 8 * Math.ceil(((count - goal) * 3) / 8), rate, stride, penalty]);
    stages.push([goal, Math.round(260 + 600 * fraction), rate * 0.85, stride, penalty]);
    count = goal;
  }
  stages.push([budget, 1050, 0.009, fine, 80], [budget, 650, 0.003, royal ? 4 : 8, royal ? 800 : 500]);
  return stages;
}
