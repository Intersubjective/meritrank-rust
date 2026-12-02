const byId = id => document.getElementById(id);
const initial = byId("initial-state");
const exportTemplate = "<!doctype html>\n" + document.documentElement.outerHTML;
const savedState = initial.outerHTML;
const payloadElement = byId("payload");
const savedPayload = payloadElement.outerHTML;
const payload = JSON.parse(payloadElement.textContent);
const { worker: workerSource, wasm, pairs, pairCount } = payload;
const workerUrl = URL.createObjectURL(new Blob([workerSource], { type: "text/javascript" }));
const worker = new Worker(workerUrl);

const account = byId("account");
const alpha = byId("alpha");
const walks = byId("walks");
const slider = byId("limit");
const status = byId("status");
const tooltip = byId("tooltip");
const canvas = byId("canvas");
const context = canvas.getContext("2d");
let start = JSON.parse(initial.textContent);
alpha.value = start.alpha;
walks.value = start.walks;
slider.value = start.limit;

const restoredParents = start.sybilParents ?? [];
const sybilParents = [];
const sybils = new Map();
const sybilIds = new Map();
const childCounts = new Map();
const nodeMenu = byId("node-menu");
const removal = byId("remove-sybils");
const simulationStatus = byId("simulation-status");
let menuAccount;
let menuOpener;
let graphEdit;
let graphFallback;
let csvImport;

let ready = false;
let requestNumber = 0;
let intended;
let running;
let shown;
let peers = [];
let visiblePeers = [];
let activeView;
let reverseRunning;
let experimentRunning;
let reverseError;
const reversePercentiles = new Map();
const reverseLabels = new Map();
const reciprocity = new ReciprocityPlot(
  byId("reciprocity-canvas"), byId("reciprocity-tooltip"), choose,
);
const experiment = new SybilExperiment(payload.demo, start.experiment, dispatch);
let edges = [];
let nodes = [];
let shownEdges = [];
let fadingEdges = [];
const networkMotion = new PointMotion();
let width = 0;
let height = 0;
let sceneRadius = 0;
let camera = { zoom: 1, x: 0, y: 0 };
let targets = [];
let drag;
let graphDragged = false;
let hover;
let hoverCursor;
let frame;

const number = new Intl.NumberFormat();

function accountName(id) {
  return sybils.get(id)?.name ?? id;
}

function avatarId(id) {
  return sybils.get(id)?.root ?? id;
}

function recordSybils(parent, children) {
  const parentName = accountName(parent);
  const root = avatarId(parent);
  const count = childCounts.get(parent) ?? 0;
  sybilParents.push(parent);
  childCounts.set(parent, count + children.length);
  for (const [index, id] of children.entries()) {
    const name = `${parentName}-sybil${count + index + 1}`;
    sybils.set(id, { name, root, parent });
    sybilIds.set(name, id);
    const option = document.createElement("option");
    option.value = name;
    byId("sybil-accounts").append(option);
  }
}

function clearManualSybils() {
  sybils.clear();
  sybilIds.clear();
  childCounts.clear();
  sybilParents.length = 0;
  byId("sybil-accounts").replaceChildren();
}

function showDatasetLabel() {
  const title = payload.label ? `${payload.label} · ${number.format(payload.pairCount)} mutual follows` : "Bluesky mutual follows";
  byId("dataset-label").textContent = title;
}

function finishCsvImport(data) {
  if (csvImport?.id !== data.id) return;
  csvImport = undefined;
  const message = byId("dataset-status");
  if (data.type === "error") {
    message.textContent = data.message;
    message.setAttribute("data-error", "");
    updateSimulationControls();
    dispatch();
    return;
  }

  const { defaultEgo, ...dataset } = data.dataset;
  Object.assign(payload, dataset);
  const settings = shown ?? start;
  start = { ego: defaultEgo, alpha: settings.alpha, walks: settings.walks, limit: Number(slider.value), view: activeView };
  alpha.value = start.alpha;
  walks.value = start.walks;
  intended = undefined;
  shown = undefined;
  graphEdit = undefined;
  graphFallback = undefined;
  peers = [];
  visiblePeers = [];
  edges = [];
  nodes = [];
  targets = [];
  shownEdges = [];
  fadingEdges = [];
  clearManualSybils();
  reversePercentiles.clear();
  reverseLabels.clear();
  reverseError = undefined;
  byId("peer-list").replaceChildren();
  byId("counts").textContent = "";
  networkMotion.entries.clear();
  resetCamera();
  reciprocity.clear();
  experiment.usePreset(dataset.demo);
  showDatasetLabel();
  message.textContent = "";
  reflectEgo();
  updateSimulationControls();
  rank(start.ego, start.alpha, start.walks, "account");
}

byId("load-csv").addEventListener("click", () => byId("dataset-file").click());
byId("dataset-file").addEventListener("change", event => {
  const file = event.target.files[0];
  event.target.value = "";
  if (!file || csvImport) return;
  closeNodeMenu();
  csvImport = { type: "import-csv", id: ++requestNumber, file, sent: false };
  const message = byId("dataset-status");
  message.removeAttribute("data-error");
  message.textContent = `Loading ${file.name}…`;
  updateSimulationControls();
  dispatch();
});

function updateSimulationControls() {
  const loading = !ready || Boolean(csvImport);
  for (const control of document.querySelectorAll("[data-rank-control]")) control.disabled = loading;
  byId("load-csv").disabled = loading;
  removal.disabled = loading || Boolean(graphEdit) || sybils.size === 0;
  byId("export").disabled = loading || Boolean(graphEdit) || graphFallback !== undefined || !shown;
  simulationStatus.textContent = sybils.size ? `${number.format(sybils.size)} simulated accounts` : "";
}

function editGraph(type, parent) {
  if (!ready || graphEdit) return;
  graphEdit = { type, id: ++requestNumber, parent, sent: false };
  updateSimulationControls();
  simulationStatus.textContent = type === "add-sybils"
    ? `Adding sybils for ${accountName(parent)}…` : "Removing sybils…";
  dispatch();
}

function finishGraphEdit(data) {
  if (graphEdit?.id !== data.id) return;
  const { type, parent } = graphEdit;
  graphEdit = undefined;
  if (data.type === "error") {
    updateSimulationControls();
    simulationStatus.textContent = data.message;
    dispatch();
    return;
  }

  const settings = intended || shown || start;
  const lastEgo = shown?.ego ?? start.ego;
  graphFallback = type === "remove-sybils" ? sybils.get(lastEgo)?.root ?? lastEgo : lastEgo;
  let ego = settings.ego;
  if (type === "add-sybils") {
    recordSybils(parent, data.children);
  } else {
    ego = sybils.get(ego)?.root ?? ego;
    clearManualSybils();
  }
  updateSimulationControls();
  rank(ego, settings.alpha, settings.walks, "simulation");
}

function closeNodeMenu(restoreFocus = false) {
  if (nodeMenu.hidden) return;
  nodeMenu.hidden = true;
  menuAccount = undefined;
  if (restoreFocus) menuOpener?.focus({ preventScroll: true });
}

function openNodeMenu(id, x, y) {
  const isExperiment = activeView === "experiment";
  if (!ready || csvImport || graphEdit || (isExperiment && experiment.results.hidden)) return;
  menuOpener = document.activeElement;
  menuAccount = id;
  byId("node-menu-label").textContent = isExperiment ? experiment.accountName(id) : accountName(id);
  byId("menu-set-ego").disabled = isExperiment ? id < 0 || id === experiment.ego : id === shown?.ego;
  const gatewayButton = byId("menu-set-gateway");
  gatewayButton.hidden = !isExperiment || id < 0 || id === experiment.ego;
  gatewayButton.disabled = isExperiment && id === experiment.data.gateway;
  nodeMenu.hidden = false;
  nodeMenu.style.left = `${Math.max(8, Math.min(x, innerWidth - nodeMenu.offsetWidth - 8))}px`;
  nodeMenu.style.top = `${Math.max(8, Math.min(y, innerHeight - nodeMenu.offsetHeight - 8))}px`;
  byId("menu-add-sybils").focus({ preventScroll: true });
}

byId("menu-add-sybils").addEventListener("click", () => {
  const id = menuAccount;
  closeNodeMenu(true);
  if (activeView === "experiment") experiment.addSybils(id);
  else editGraph("add-sybils", id);
});
byId("menu-set-gateway").addEventListener("click", () => {
  const id = menuAccount;
  closeNodeMenu(true);
  experiment.selectGateway(id);
});
byId("menu-set-ego").addEventListener("click", () => {
  const id = menuAccount;
  closeNodeMenu(true);
  if (activeView === "experiment") experiment.selectEgo(id);
  else choose(id);
});
removal.addEventListener("click", () => editGraph("remove-sybils"));
document.addEventListener("pointerdown", event => {
  if (!nodeMenu.contains(event.target)) closeNodeMenu();
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape") closeNodeMenu(true);
});
window.addEventListener("resize", () => closeNodeMenu());
window.addEventListener("scroll", () => closeNodeMenu(), true);

function rank(ego, nextAlpha, walkCount, source) {
  closeNodeMenu();
  intended = { type: "rank", id: ++requestNumber, ego, alpha: nextAlpha, walks: walkCount, source, exclude: shown?.ego };
  byId("account-error").textContent = "";
  byId("settings-error").textContent = "";
  status.textContent = ego === undefined ? "Choosing a random ego…" : `Calculating ranks for account ${accountName(ego)}…`;
  refreshReciprocity();
  dispatch();
}

function dispatch() {
  if (!ready || running || reverseRunning || experimentRunning) return;
  if (csvImport) {
    if (!csvImport.sent) {
      csvImport.sent = true;
      worker.postMessage(csvImport);
    }
    return;
  }
  if (graphEdit) {
    if (!graphEdit.sent) {
      graphEdit.sent = true;
      worker.postMessage(graphEdit);
    }
    return;
  }
  if (intended) {
    running = intended;
    worker.postMessage(running);
    return;
  }
  if (activeView === "experiment" && shown) {
    const request = experiment.request(shown.alpha, shown.walks);
    if (request) {
      experimentRunning = { ...request, type: "experiment", id: ++requestNumber };
      worker.postMessage(experimentRunning);
    }
    return;
  }
  if (activeView !== "reciprocity" || !shown || reverseError) return;
  const peer = visiblePeers.find(peer => !reversePercentiles.has(peer.id));
  if (peer) {
    reverseRunning = {
      type: "reverse", id: shown.id, ego: shown.ego, alpha: shown.alpha, walks: shown.walks, peer: peer.id,
    };
    worker.postMessage(reverseRunning);
  }
}

function reflectReversePercentile(id) {
  const label = reverseLabels.get(id);
  if (!label) return;
  const percentile = reversePercentiles.get(id);
  label.hidden = activeView !== "reciprocity" || percentile === undefined;
  label.textContent = percentile === undefined ? "" : `For you P${percentile}`;
}

function refreshReciprocity() {
  if (activeView !== "reciprocity") return;
  const message = byId("reciprocity-status");
  if (intended || !shown) {
    message.textContent = status.textContent;
    return;
  }
  const done = visiblePeers.filter(peer => reversePercentiles.has(peer.id)).length;
  reciprocity.update(visiblePeers, reversePercentiles);
  if (reverseError) {
    message.textContent = reverseError;
  } else if (done < visiblePeers.length) {
    message.textContent = `Account ${accountName(shown.ego)} · Calculating your percentile from each peer (${done} of ${visiblePeers.length})…`;
  } else {
    message.textContent = done ? `Account ${accountName(shown.ego)} · ${done} peers` : `Account ${accountName(shown.ego)} · No peers received a score for these settings.`;
  }
}

function reflectEgo() {
  account.value = activeView === "experiment" ? experiment.ego : accountName(shown?.ego ?? start.ego);
}

function showView(view) {
  closeNodeMenu();
  const views = ["experiment", "network", "reciprocity"];
  activeView = views.includes(view) ? view : "experiment";
  const isExperiment = activeView === "experiment";
  byId("settings-form").parentElement.classList.toggle("experiment-controls", isExperiment);
  byId("account-label").textContent = isExperiment ? "Experiment ego account ID" : "Ego account ID or name";
  byId("account-error").textContent = "";
  account.inputMode = isExperiment ? "numeric" : "text";
  if (isExperiment) account.removeAttribute("list");
  else account.setAttribute("list", "sybil-accounts");
  reflectEgo();
  for (const control of document.querySelectorAll("[data-exploration-control]")) {
    control.hidden = isExperiment;
  }
  for (const name of views) {
    byId(`${name}-view`).hidden = name !== activeView;
    byId(`${name}-tab`).setAttribute("aria-pressed", String(name === activeView));
  }
  for (const id of reverseLabels.keys()) reflectReversePercentile(id);
  refreshReciprocity();
  dispatch();
}

byId("experiment-tab").addEventListener("click", () => showView("experiment"));
byId("network-tab").addEventListener("click", () => showView("network"));
byId("reciprocity-tab").addEventListener("click", () => showView("reciprocity"));

worker.onmessage = ({ data }) => {
  if (data.type === "ready") {
    URL.revokeObjectURL(workerUrl);
    for (const [index, children] of data.groups.entries()) {
      recordSybils(restoredParents[index], children);
    }
    reflectEgo();
    ready = true;
    updateSimulationControls();
    dispatch();
    return;
  }
  if (data.id === undefined) {
    status.textContent = data.message;
    experiment.status.textContent = data.message;
    refreshReciprocity();
    return;
  }
  if (data.type === "imported" || data.request === "import-csv") {
    finishCsvImport(data);
    return;
  }
  if (data.type === "edited" || data.request === "add-sybils" || data.request === "remove-sybils") {
    finishGraphEdit(data);
    return;
  }
  if (data.type === "experiment" || data.request === "experiment") {
    if (experimentRunning?.id !== data.id) return;
    const request = experimentRunning;
    experimentRunning = undefined;
    const selection = !intended && experiment.receive(request, data);
    if (selection && activeView === "experiment") {
      byId("account-error").textContent = selection.error ?? "";
      if (!selection.error) reflectEgo();
    }
    dispatch();
    return;
  }
  if (data.type === "reverse" || data.request === "reverse") {
    reverseRunning = undefined;
    if (shown?.id === data.id) {
      if (data.type === "error") {
        reverseError = data.message;
      } else {
        reversePercentiles.set(data.peer, data.percentile);
        reflectReversePercentile(data.peer);
      }
      refreshReciprocity();
    }
    dispatch();
    return;
  }
  if (running?.id !== data.id) return;
  const completed = running;
  running = undefined;
  if (intended?.id !== data.id) {
    dispatch();
    return;
  }
  intended = undefined;
  if (data.type === "error") {
    if (graphFallback !== undefined && completed.ego !== graphFallback) {
      rank(graphFallback, completed.alpha, completed.walks, "simulation");
      return;
    }
    const error = completed.source === "settings" ? "settings-error" : "account-error";
    byId(error).textContent = data.message;
    status.textContent = shown ? "" : data.message;
    refreshReciprocity();
    dispatch();
    return;
  }

  if (shown?.ego !== data.ego) resetCamera();
  shown = { ...completed, ego: data.ego };
  graphFallback = undefined;
  reversePercentiles.clear();
  reverseError = undefined;
  if (activeView !== "experiment") reflectEgo();
  const [count, ...values] = data.result;
  const directContacts = new Set();
  edges = [];
  for (let index = count * 2; index < values.length; index += 2) {
    const source = values[index];
    const target = values[index + 1];
    edges.push([source, target]);
    if (source === shown.ego) directContacts.add(target);
    if (target === shown.ego) directContacts.add(source);
  }
  peers = Array.from({ length: count }, (_, index) => {
    const id = values[index * 2];
    return {
      id, name: accountName(id), avatarId: avatarId(id), percentile: values[index * 2 + 1],
      direct: directContacts.has(id), sybil: id < 0,
    };
  });
  updateSimulationControls();
  status.textContent = peers.length ? "" : "No peers received a score for these settings.";
  updateView();
};

worker.onerror = event => {
  status.textContent = event.message || "The MeritRank engine could not start.";
  experiment.status.textContent = status.textContent;
  if (activeView === "reciprocity") byId("reciprocity-status").textContent = status.textContent;
};

function choose(ego) {
  const settings = intended || shown || start;
  rank(ego, settings.alpha, settings.walks, "account");
}

byId("account-form").addEventListener("submit", event => {
  event.preventDefault();
  const text = account.value.trim();
  const isDatasetId = /^\d+$/.test(text) && Number(text) <= 0xFFFFFFFF;
  if (activeView === "experiment") {
    byId("account-error").textContent = isDatasetId ? "" : "Enter an original account ID.";
    if (isDatasetId) experiment.selectEgo(Number(text));
  } else if (sybilIds.has(text)) {
    choose(sybilIds.get(text));
  } else if (isDatasetId) {
    choose(Number(text));
  } else {
    byId("account-error").textContent = "Enter an account ID or an existing sybil name.";
  }
});

byId("random-ego").addEventListener("click", () => {
  if (activeView === "experiment") {
    byId("account-error").textContent = "";
    experiment.selectEgo();
  } else {
    choose(undefined);
  }
});

byId("reset-experiment").addEventListener("click", () => {
  experiment.reset();
  const defaults = payload.defaults;
  alpha.value = defaults.alpha;
  walks.value = defaults.walks;
  byId("export").disabled = true;
  reflectEgo();
  rank((intended || shown || start).ego, defaults.alpha, defaults.walks, "settings");
});

byId("settings-form").noValidate = true;
byId("settings-form").addEventListener("submit", event => {
  event.preventDefault();
  if (!alpha.validity.valid || !walks.validity.valid) {
    byId("settings-error").textContent = "Enter alpha from 0 to 0.99 and 100 to 50,000 whole walks.";
    return;
  }
  rank((intended || shown || start).ego, alpha.valueAsNumber, walks.valueAsNumber, "settings");
});

slider.addEventListener("input", updateView);

function updateView() {
  const limit = Number(slider.value);
  byId("limit-value").value = slider.value;
  if (!shown) return;

  const visible = peers.slice(0, limit);
  visiblePeers = visible;
  const ego = {
    id: shown.ego, name: accountName(shown.ego), avatarId: avatarId(shown.ego), x: 0, y: 0, radius: 25,
    ego: true, sybil: shown.ego < 0,
  };
  nodes = [ego];
  sceneRadius = 0;
  let index = 0;
  for (let ring = 1; index < visible.length; ring++) {
    const slots = 2 + 6 * ring;
    const ringCount = Math.min(slots, visible.length - index);
    const distance = 105 * ring;
    sceneRadius = distance;
    for (let slot = 0; slot < ringCount; slot++, index++) {
      const angle = 2 * Math.PI * slot / ringCount + ring * 0.56;
      const peer = visible[index];
      nodes.push({
        ...peer,
        x: distance * Math.cos(angle),
        y: distance * Math.sin(angle),
        radius: 4 + 16 * Math.log1p(peer.percentile / 10) / Math.log1p(10),
      });
    }
  }

  const ids = new Set(nodes.map(node => node.id));
  const nextEdges = edges.filter(([source, target]) => ids.has(source) && ids.has(target));
  const nextKeys = new Set(nextEdges.map(edge => edge.join(",")));
  fadingEdges = width && height
    ? shownEdges.concat(fadingEdges).filter(edge => !nextKeys.has(edge.join(",")))
    : [];
  shownEdges = nextEdges;
  positionNetwork();
  byId("counts").textContent = `Account ${accountName(ego.id)} · ${number.format(visible.length)} peers · ${number.format(shownEdges.length)} mutual connections`;

  const list = byId("peer-list");
  const fragment = document.createDocumentFragment();
  reverseLabels.clear();
  for (const peer of visible) {
    const item = document.createElement("li");
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.account = peer.id;
    const identity = document.createElement("span");
    identity.className = "peer-account";
    identity.append(avatarElement(peer.avatarId, peer.direct, peer.sybil), String(peer.name));
    if (peer.direct) identity.title = "Direct mutual follow";
    if (peer.sybil) identity.title = peer.direct ? "Simulated sybil · Direct mutual follow" : "Simulated sybil";
    const scores = document.createElement("span");
    scores.className = "peer-scores";
    const score = document.createElement("span");
    score.className = "score";
    score.textContent = `P${peer.percentile}`;
    score.title = "Your MeritRank percentile for them";
    const reverse = document.createElement("span");
    reverse.className = "reverse-score";
    reverse.title = "Their MeritRank percentile for you";
    reverseLabels.set(peer.id, reverse);
    reflectReversePercentile(peer.id);
    scores.append(score, reverse);
    button.append(identity, scores);
    button.addEventListener("click", () => choose(peer.id));
    item.append(button);
    fragment.append(item);
  }
  list.replaceChildren(fragment);
  list.scrollTop = 0;
  scheduleDraw();
  refreshReciprocity();
  dispatch();
}

function positionNetwork() {
  if (!width || !height) return;
  const fit = Math.min(1.25, Math.max(0.1, (Math.min(width, height) / 2 - 42) / (sceneRadius || 105)));
  const positions = nodes.map(node => ({ ...node, x: node.x * fit, y: node.y * fit }));
  networkMotion.update(positions, node => sybils.get(node.id)?.parent);
}

function scheduleDraw() {
  if (frame === undefined) frame = requestAnimationFrame(draw);
}

function draw() {
  frame = undefined;
  if (!width || !height) {
    targets = [];
    return;
  }
  const density = window.devicePixelRatio || 1;
  const pixelWidth = Math.round(width * density);
  const pixelHeight = Math.round(height * density);
  if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
  if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
  context.setTransform(density, 0, 0, density, 0, 0);
  context.clearRect(0, 0, width, height);

  const { points: positions, moving } = networkMotion.sample();
  const centerX = width / 2 + camera.x;
  const centerY = height / 2 + camera.y;
  targets = positions.map(node => ({
    ...node,
    x: centerX + node.x * camera.zoom,
    y: centerY + node.y * camera.zoom,
    radius: node.radius * Math.min(camera.zoom, 2),
  }));
  if (hoverCursor) updateHover(hoverCursor);
  const points = new Map(targets.map(node => [node.id, node]));
  fadingEdges = fadingEdges.filter(([a, b]) =>
    points.has(a) && points.has(b) && (points.get(a).leaving || points.get(b).leaving));
  const visibleEdges = shownEdges.concat(fadingEdges);
  const crowded = visibleEdges.length > 300;
  if (crowded) drawEdgeLayers(visibleEdges, points, "#5aa39545", 0.8, 3.2);
  else drawEdgeLayers(visibleEdges, points, "#76d5c078", 1, 4.5);
  if (hover) {
    const incident = visibleEdges.filter(edge => edge.includes(hover.id));
    drawEdgeLayers(incident, points, "#99f2db", 1.65, 5.5);
  }

  for (const node of targets) {
    const border = node.ego || hover?.id === node.id ? "#75e1ce" : undefined;
    context.globalAlpha = node.opacity;
    drawAvatar(context, node.avatarId, node.x, node.y, node.radius, {
      border, direct: node.direct, sybil: node.sybil,
    });
    if (node.ego) {
      context.fillStyle = "#ecf9f7";
      context.font = "600 14px system-ui";
      context.textAlign = "center";
      context.fillText(String(node.name), node.x, node.y + node.radius + 19, Math.max(50, width - 20));
    }
  }
  context.globalAlpha = 1;
  if (moving) scheduleDraw();
}

function drawEdgeLayers(edges, points, color, lineWidth, arrowSize) {
  const layers = [[], [], [], [], []];
  for (const edge of edges) {
    const [a, b] = edge;
    const opacity = Math.min(points.get(a)?.opacity ?? 0, points.get(b)?.opacity ?? 0);
    if (opacity > 0) layers[Math.min(4, Math.floor(opacity * 5))].push(edge);
  }
  for (const [index, layer] of layers.entries()) {
    if (!layer.length) continue;
    context.globalAlpha = (index + 1) / layers.length;
    drawEdges(layer, points, color, lineWidth, arrowSize);
  }
  context.globalAlpha = 1;
}

function drawEdges(items, points, color, lineWidth, arrowSize) {
  context.strokeStyle = color;
  context.lineWidth = lineWidth;
  context.beginPath();
  for (const [source, target] of items) {
    const a = points.get(source);
    const b = points.get(target);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const distance = Math.hypot(dx, dy);
    if (!distance) continue;
    const ux = dx / distance;
    const uy = dy / distance;
    // Keep both arrows visible when adjacent circles overlap at low zoom.
    const insetA = Math.min(a.radius + 1, distance * 0.32);
    const insetB = Math.min(b.radius + 1, distance * 0.32);
    const x1 = a.x + ux * insetA;
    const y1 = a.y + uy * insetA;
    const x2 = b.x - ux * insetB;
    const y2 = b.y - uy * insetB;
    const size = Math.min(arrowSize, (distance - insetA - insetB) / 2.4);
    context.moveTo(x1, y1);
    context.lineTo(x2, y2);
    arrow(x1, y1, -ux, -uy, size);
    arrow(x2, y2, ux, uy, size);
  }
  context.stroke();
}

function arrow(x, y, ux, uy, size) {
  const backX = x - size * ux;
  const backY = y - size * uy;
  context.moveTo(backX - uy * size * 0.52, backY + ux * size * 0.52);
  context.lineTo(x, y);
  context.lineTo(backX + uy * size * 0.52, backY - ux * size * 0.52);
}

function point(event) {
  const rect = canvas.getBoundingClientRect();
  return { x: event.clientX - rect.left, y: event.clientY - rect.top };
}

function hit({ x, y }) {
  let nearest;
  let distance = Infinity;
  for (const node of targets) {
    if (node.leaving || node.opacity < 0.15) continue;
    const candidate = Math.hypot(node.x - x, node.y - y);
    if (candidate < distance && candidate <= node.radius + 2) {
      nearest = node;
      distance = candidate;
    }
  }
  return nearest;
}

function clearHover() {
  hoverCursor = undefined;
  updateHover();
}

function updateHover(cursor) {
  const next = cursor ? hit(cursor) : undefined;
  const changed = next?.id !== hover?.id;
  hover = next;
  if (next) {
    canvas.classList.add("over-node");
    const contact = next.direct ? "\nDirect mutual follow" : "";
    const simulated = next.sybil ? "\nSimulated sybil" : "";
    tooltip.textContent = next.ego
      ? `Ego ${next.name}${simulated}`
      : `Account ${next.name}\nMeritRank percentile P${next.percentile}${contact}${simulated}`;
    positionTooltip(tooltip, cursor.x, cursor.y, width, height);
  } else {
    tooltip.hidden = true;
    canvas.classList.remove("over-node");
  }
  return changed;
}

canvas.addEventListener("pointermove", event => {
  const cursor = point(event);
  if (drag?.id === event.pointerId) {
    const dx = cursor.x - drag.start.x;
    const dy = cursor.y - drag.start.y;
    if (Math.hypot(dx, dy) > 4) drag.moved = true;
    if (drag.moved) {
      canvas.classList.add("dragging");
      camera.x = drag.x + dx;
      camera.y = drag.y + dy;
      scheduleDraw();
    }
    return;
  }
  hoverCursor = cursor;
  if (updateHover(cursor)) scheduleDraw();
});

canvas.addEventListener("pointerleave", () => { clearHover(); scheduleDraw(); });
canvas.addEventListener("pointerdown", event => {
  if (event.button !== 0 || drag) return;
  graphDragged = false;
  drag = { id: event.pointerId, start: point(event), x: camera.x, y: camera.y, moved: false };
  canvas.setPointerCapture(event.pointerId);
  clearHover();
  scheduleDraw();
});

function finishDrag(event) {
  if (drag?.id !== event.pointerId) return;
  graphDragged = drag.moved || event.type !== "pointerup";
  drag = undefined;
  canvas.classList.remove("dragging");
}

canvas.addEventListener("pointerup", finishDrag);
canvas.addEventListener("pointercancel", finishDrag);
canvas.addEventListener("lostpointercapture", finishDrag);
canvas.addEventListener("click", event => {
  if (graphDragged) return;
  const node = hit(point(event));
  if (node && !node.ego) choose(node.id);
});
canvas.addEventListener("wheel", event => {
  event.preventDefault();
  closeNodeMenu();
  const cursor = point(event);
  zoomBy(event.deltaY < 0 ? 1.12 : 1 / 1.12, cursor.x, cursor.y);
}, { passive: false });

function zoomBy(factor, x = width / 2, y = height / 2) {
  const next = Math.max(0.35, Math.min(6, camera.zoom * factor));
  const ratio = next / camera.zoom;
  camera.x = x - width / 2 - (x - width / 2 - camera.x) * ratio;
  camera.y = y - height / 2 - (y - height / 2 - camera.y) * ratio;
  camera.zoom = next;
  clearHover();
  scheduleDraw();
}

function resetCamera() {
  camera = { zoom: 1, x: 0, y: 0 };
  clearHover();
  scheduleDraw();
}

byId("zoom-in").addEventListener("click", () => zoomBy(1.25));
byId("zoom-out").addEventListener("click", () => zoomBy(0.8));
byId("reset").addEventListener("click", resetCamera);
new ResizeObserver(([entry]) => {
  ({ width, height } = entry.contentRect);
  positionNetwork();
  scheduleDraw();
}).observe(canvas);

const experimentView = byId("experiment-view");
bindNodeMenu(experimentView, event => {
  const target = event.target.closest("[data-experiment-account]");
  return target ? Number(target.dataset.experimentAccount) : undefined;
}, openNodeMenu);
experimentView.addEventListener("click", event => {
  const button = event.target.closest("button[data-experiment-account]");
  if (!button) return;
  const rect = button.getBoundingClientRect();
  openNodeMenu(Number(button.dataset.experimentAccount), rect.left, rect.bottom);
});
bindNodeMenu(canvas, event => hit(point(event))?.id, openNodeMenu);
bindNodeMenu(reciprocity.canvas, event => reciprocity.hit(reciprocity.position(event))?.peer.id, openNodeMenu);
bindNodeMenu(byId("peer-list"), event => {
  const button = event.target.closest("button[data-account]");
  return button ? Number(button.dataset.account) : undefined;
}, openNodeMenu);

byId("export").addEventListener("click", () => {
  const state = JSON.stringify({ ego: shown.ego, alpha: shown.alpha, walks: shown.walks, limit: Number(slider.value), view: activeView, sybilParents, experiment: experiment.state });
  const embedded = JSON.stringify(payload).replaceAll("<", "\\u003c");
  const html = exportTemplate
    .replace(savedState, () => savedState.replace(initial.textContent, () => state))
    .replace(savedPayload, () => savedPayload.replace(payloadElement.textContent, () => embedded));
  const url = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${payload.label ? "meritrank" : "bluesky-meritrank"}-ego-${accountName(shown.ego)}.html`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
});

showDatasetLabel();
showView(start.view);
rank(start.ego, start.alpha, start.walks, "account");
worker.postMessage({ type: "load", wasm, pairs, pairCount, sybilParents: restoredParents });
