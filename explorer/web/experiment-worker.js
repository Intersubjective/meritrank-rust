const EXPERIMENT_SIZES = [3, 30, 300];
const EXPERIMENT_TOP = 20;

function experimentRanks(frame) {
  const ranks = new Map();
  for (let i = 1; i < frame.length; i += 2) {
    ranks.set(frame[i], { id: frame[i], rank: (i + 1) / 2, score: frame[i + 1] });
  }
  return ranks;
}

function buildExperimentScenario(engine, gateway, mode, size, parents) {
  const sybils = new Map();
  const childCounts = new Map();
  function add(parent) {
    const parentInfo = sybils.get(parent);
    const count = childCounts.get(parent) ?? 0;
    const children = engine.add_sybils(BigInt(parent));
    for (const [index, id] of children.entries()) {
      sybils.set(id, {
        name: `${parentInfo?.name ?? parent}-sybil${count + index + 1}`,
        avatarId: parentInfo?.avatarId ?? parent,
        parent,
      });
    }
    childCounts.set(parent, count + children.length);
    return children;
  }

  const [firstSybil] = add(gateway);
  for (let total = 3; total < size; total += 3) {
    add(mode === "expanded" ? gateway : firstSybil);
  }

  const manual = new Set();
  for (const parent of parents) {
    for (const child of add(parent)) manual.add(child);
  }
  return { sybils, manual };
}

function measureExperiment(engine, { ego, gateway, alpha, walks, mode, additions }, simulationParents) {
  const measure = () => engine.experiment_frame(BigInt(ego), alpha, walks);
  engine.remove_sybils();
  try {
    const baseline = experimentRanks(measure());
    const topBefore = [...baseline.values()].slice(0, EXPERIMENT_TOP);
    const original = new Set(topBefore.map(entry => entry.id));
    const cases = [];
    let scoreScale = topBefore[0]?.score ?? 0;
    for (const size of EXPERIMENT_SIZES) {
      engine.remove_sybils();
      const parents = additions.find(branch => branch.size === size)?.parents ?? [];
      const { sybils, manual } = buildExperimentScenario(engine, gateway, mode, size, parents);
      const frame = measure();
      const after = experimentRanks(frame);
      const ranked = [...after.values()];
      const topAfter = ranked.slice(0, EXPERIMENT_TOP);
      const best = ranked.find(entry => entry.id < 0);
      const originalParents = [...sybils.values()].map(sybil => sybil.parent).filter(parent => parent >= 0);
      // Include the complete simulated tree, even when some children have no score.
      const ids = new Set([...original, ...topAfter.map(entry => entry.id), gateway, ...originalParents, ...sybils.keys()]);
      const rows = [...ids].map(id => ({
        id, before: baseline.get(id), after: after.get(id),
        ...sybils.get(id), manual: manual.has(id),
      }));
      for (const row of rows) {
        scoreScale = Math.max(scoreScale, row.before?.score ?? 0, row.after?.score ?? 0);
      }
      cases.push({
        size, manualCount: manual.size, reached: frame[0],
        retained: topAfter.filter(entry => original.has(entry.id)).length,
        bestRank: best?.rank, bestName: sybils.get(best?.id)?.name, rows,
      });
    }
    return { topCount: topBefore.length, cases, scoreScale, ego, gateway, alpha, walks };
  } finally {
    engine.remove_sybils();
    for (const parent of simulationParents) engine.add_sybils(BigInt(parent));
  }
}
