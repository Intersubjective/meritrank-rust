const cache = new Map();
const reciprocalCache = new Map();
const experimentCache = new Map();
const simulationParents = [];
let engine;

function decode(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < bytes.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function remember(entries, key, limit, calculate) {
  let value;
  if (entries.has(key)) {
    value = entries.get(key);
    entries.delete(key);
  } else {
    value = calculate();
  }
  entries.set(key, value);
  if (entries.size > limit) entries.delete(entries.keys().next().value);
  return value;
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === "load") {
      const ids = decodePairs(data.pairs, data.pairCount);
      await wasm_bindgen({ module_or_path: decode(data.wasm) });
      engine = new wasm_bindgen.Explorer(ids);
      simulationParents.push(...data.sybilParents);
      const groups = simulationParents.map(parent => engine.add_sybils(BigInt(parent)));
      self.postMessage({ type: "ready", groups });
      return;
    }
    if (data.type === "import-csv") {
      const dataset = importCsv(await data.file.text());
      const replacement = new wasm_bindgen.Explorer(dataset.ids);
      engine.free();
      engine = replacement;
      cache.clear();
      reciprocalCache.clear();
      experimentCache.clear();
      simulationParents.length = 0;
      const { ids, ...packed } = dataset;
      self.postMessage({ type: "imported", id: data.id, dataset: { ...packed, label: data.file.name } });
      return;
    }
    const { id, alpha, walks, peer } = data;
    let { ego } = data;
    if (data.type === "add-sybils" || data.type === "remove-sybils") {
      let children;
      if (data.type === "add-sybils") {
        children = engine.add_sybils(BigInt(data.parent));
        simulationParents.push(data.parent);
      } else {
        engine.remove_sybils();
        simulationParents.length = 0;
      }
      cache.clear();
      reciprocalCache.clear();
      self.postMessage({ type: "edited", id, children });
    } else if (data.type === "experiment") {
      if (ego === undefined) {
        ego = Number(engine.random_dataset_account(Math.random(), BigInt(data.exclude)));
      }
      const preferred = ego === data.demoEgo ? BigInt(data.demoGateway) : undefined;
      const defaultGateway = Number(engine.experiment_gateway(BigInt(ego), preferred));
      const gateway = data.gateways.find(([account]) => account === ego)?.[1] ?? defaultGateway;
      const directGateway = engine.experiment_gateway_is_direct(BigInt(ego), BigInt(gateway));
      const additions = data.additions.filter(branch =>
        branch.ego === ego && (branch.gateway ?? defaultGateway) === gateway);
      const key = JSON.stringify([ego, gateway, alpha, walks, data.mode, additions]);
      const result = remember(experimentCache, key, 4, () => ({
        ...measureExperiment(engine, { ...data, ego, gateway, additions }, simulationParents),
        defaultGateway, directGateway,
      }));
      self.postMessage({ type: "experiment", id, result });
    } else if (data.type === "reverse") {
      const key = JSON.stringify([ego, peer, alpha, walks]);
      const percentile = remember(reciprocalCache, key, 1600, () => engine.percentile(BigInt(peer), BigInt(ego), alpha, walks));
      self.postMessage({ type: "reverse", id, peer, percentile });
    } else {
      if (ego === undefined) {
        const excluded = data.exclude === undefined ? undefined : BigInt(data.exclude);
        ego = Number(engine.random_account(Math.random(), excluded));
      }
      const key = JSON.stringify([ego, alpha, walks]);
      const result = remember(cache, key, 8, () => engine.rank(BigInt(ego), alpha, walks));
      self.postMessage({ type: "result", id, ego, result });
    }
  } catch (error) {
    self.postMessage({ type: "error", request: data.type, id: data.id, peer: data.peer, message: error.message ?? String(error) });
  }
};
