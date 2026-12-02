const EXPERIMENT_DEFAULT_MODE = "expanded";
const EXPERIMENT_DEFAULT_SIZE = 3;
const experimentPercent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 3 });

class SybilExperiment {
  constructor(preset, saved, requestUpdate) {
    this.preset = preset;
    this.ego = saved?.ego ?? preset.ego;
    this.additions = saved?.additions ?? [];
    this.gateways = new Map(saved?.gateways);
    this.expanded = new Map((saved?.expanded ?? []).map(([key, ids]) => [key, new Set(ids)]));
    this.requestUpdate = requestUpdate;
    this.mode = byId("experiment-mode");
    this.status = byId("experiment-status");
    this.results = byId("experiment-results");
    this.mode.value = saved?.mode === "fixed" ? "fixed" : EXPERIMENT_DEFAULT_MODE;
    this.size = [3, 30, 300].includes(saved?.size) ? saved.size : EXPERIMENT_DEFAULT_SIZE;
    byId("clear-experiment-sybils").addEventListener("click", () => this.clearSybils());
    this.renderFlow();
    this.mode.addEventListener("change", () => {
      this.explain();
      requestUpdate();
    });
    this.explain();
  }

  reset() {
    this.ego = this.preset.ego;
    this.mode.value = EXPERIMENT_DEFAULT_MODE;
    this.size = EXPERIMENT_DEFAULT_SIZE;
    this.additions = [];
    this.gateways.clear();
    this.expanded.clear();
    this.selection = undefined;
    this.results.hidden = true;
    this.status.textContent = "Resetting experiment…";
    this.explain();
    this.renderFlow();
  }

  usePreset(preset) {
    this.preset = preset;
    this.finished = undefined;
    this.data = undefined;
    this.reset();
  }

  get state() {
    return {
      ego: this.ego, mode: this.mode.value, size: this.size,
      ...(this.additions.length && { additions: this.additions }),
      ...(this.gateways.size && { gateways: [...this.gateways] }),
      ...(this.expanded.size && {
        expanded: [...this.expanded].map(([key, ids]) => [key, [...ids]]),
      }),
    };
  }

  explain(size = this.size) {
    byId("experiment-explanation").textContent = this.mode.value === "fixed"
      ? "In this preset, the first three sybils connect to the gateway. Later preset sybils connect inside the cluster."
      : `In this preset, all ${size} sybils connect directly to the gateway.`;
  }

  matchesScenario(branch) {
    return branch.ego === this.ego && branch.mode === this.mode.value && branch.size === this.size &&
      (branch.gateway ?? this.data.defaultGateway) === this.data.gateway;
  }

  scenarioKey() {
    return JSON.stringify([this.ego, this.data.gateway, this.mode.value, this.size]);
  }

  setExpanded(id, open) {
    const key = this.scenarioKey();
    const ids = this.expanded.get(key) ?? new Set();
    if (open) ids.add(id);
    else ids.delete(id);
    if (ids.size) this.expanded.set(key, ids);
    else this.expanded.delete(key);
  }

  addSybils(parent) {
    if (this.results.hidden) return;
    const existing = this.additions.find(branch => this.matchesScenario(branch));
    const branch = {
      ego: this.ego, gateway: this.data.gateway, mode: this.mode.value, size: this.size,
      parents: [...(existing?.parents ?? []), parent],
    };
    this.additions = [...this.additions.filter(item => item !== existing), branch];
    this.setExpanded(parent, true);
    this.requestUpdate();
  }

  clearSybils() {
    this.additions = this.additions.filter(branch => !this.matchesScenario(branch));
    for (const id of this.expanded.get(this.scenarioKey()) ?? []) {
      if (id < -this.size) this.setExpanded(id, false);
    }
    this.requestUpdate();
  }

  accountName(id) {
    const selected = this.data?.cases.find(result => result.size === this.size);
    return selected?.rows.find(row => row.id === id)?.name ?? id;
  }

  selectGateway(id) {
    if (this.results.hidden) return;
    if (id === this.data.defaultGateway) this.gateways.delete(this.ego);
    else this.gateways.set(this.ego, id);
    this.requestUpdate();
  }

  requestKey(ego, mode, alpha, walks) {
    const additions = this.additions.filter(branch => branch.ego === ego && branch.mode === mode);
    return JSON.stringify([ego, this.gateways.get(ego), mode, alpha, walks, additions]);
  }

  renderFlow(selected) {
    const override = this.gateways.get(this.ego);
    const gateway = override ?? (this.ego === this.preset.ego
      ? this.preset.gateway : this.data?.ego === this.ego ? this.data.defaultGateway : undefined);
    const flow = byId("experiment-flow");
    const ego = this.flowNode("Ego", this.ego);
    if (gateway === undefined) {
      flow.replaceChildren(ego);
      return;
    }
    const direct = this.data?.gateway === gateway ? this.data.directGateway : override === undefined;
    const cluster = document.createElement("span");
    cluster.className = "experiment-flow-node";
    const text = document.createElement("span");
    const primary = document.createElement("strong");
    primary.textContent = `${this.size} preset sybils`;
    const detail = document.createElement("small");
    detail.textContent = selected?.manualCount ? `+${selected.manualCount} manual` : "Sybil cluster";
    text.append(primary, detail);
    cluster.append(avatarElement(gateway, false, true), text);
    flow.replaceChildren(ego, this.flowNode("Gateway", gateway, true, direct), cluster);
  }

  flowNode(role, id, gateway = false, direct = false) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.experimentAccount = id;
    button.className = "experiment-flow-node";
    if (gateway) {
      button.classList.add("experiment-flow-gateway");
      if (!direct) button.classList.add("experiment-flow-indirect");
    }
    const text = document.createElement("span");
    const title = document.createElement("strong");
    title.textContent = role;
    const account = document.createElement("small");
    account.textContent = gateway && !direct ? `${id} · indirect` : id;
    text.append(title, account);
    button.append(avatarElement(id, direct), text);
    return button;
  }

  selectEgo(ego) {
    this.selection = { ego };
    this.requestUpdate();
  }

  request(alpha, walks) {
    const mode = this.mode.value;
    const ego = this.selection ? this.selection.ego : this.ego;
    const key = this.requestKey(ego, mode, alpha, walks);
    if (!this.selection && key === this.finished) {
      this.results.hidden = !this.data;
      this.status.textContent = this.finishedStatus;
      return undefined;
    }
    this.results.hidden = true;
    this.status.textContent = ego === undefined
      ? "Selecting a random ego…"
      : "Calculating the baseline and all three cluster sizes…";
    return {
      ego, exclude: this.ego, demoEgo: this.preset.ego, demoGateway: this.preset.gateway,
      mode, alpha, walks, key, selection: this.selection,
      additions: this.additions.filter(branch => branch.mode === mode),
      gateways: [...this.gateways],
    };
  }

  receive(request, data) {
    if (request.mode !== this.mode.value || request.selection !== this.selection) return;
    this.selection = undefined;
    if (data.type === "error") {
      if (request.selection) return { error: data.message };
      this.finished = request.key;
      this.data = undefined;
      this.finishedStatus = data.message;
      this.status.textContent = this.finishedStatus;
      return;
    }
    this.data = data.result;
    this.ego = this.data.ego;
    this.finished = this.requestKey(this.ego, request.mode, request.alpha, request.walks);
    this.finishedStatus = `Alpha ${this.data.alpha} · ${this.data.walks.toLocaleString()} walks per condition`;
    this.status.textContent = this.finishedStatus;
    this.results.hidden = false;
    this.render();
    return request.selection ? { ego: this.ego } : undefined;
  }

  render() {
    const { cases, topCount, walks } = this.data;
    const selected = cases.find(result => result.size === this.size);
    this.explain();
    this.renderFlow(selected);
    byId("clear-experiment-sybils").hidden = selected.manualCount === 0;
    const maxReached = Math.max(1, ...cases.map(result => result.reached));
    const sizes = byId("experiment-sizes");
    const focus = sizes.contains(document.activeElement);
    const buttons = cases.map(result => {
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.experimentSize = result.size;
      button.setAttribute("aria-pressed", String(result === selected));
      const size = document.createElement("strong");
      size.textContent = result.manualCount
        ? `${result.size} + ${result.manualCount} sybils`
        : `${result.size} sybils`;
      const reached = document.createElement("span");
      reached.textContent = `${experimentPercent.format(result.reached / walks)} of walks`;
      const meter = document.createElement("span");
      meter.className = "experiment-walk-meter";
      meter.setAttribute("aria-hidden", "true");
      meter.style.setProperty("--walk-share", `${100 * result.reached / maxReached}%`);
      button.append(size, reached, meter);
      button.addEventListener("click", () => {
        this.size = result.size;
        this.render();
      });
      return button;
    });
    sizes.replaceChildren(...buttons);
    if (focus) sizes.querySelector('[aria-pressed="true"]').focus({ preventScroll: true });

    byId("metric-reached").textContent = experimentPercent.format(selected.reached / walks);
    byId("metric-retained-label").textContent = topCount < 20 ? "Original ranked peers retained" : "Original top 20 retained";
    byId("metric-retained").textContent = topCount ? `${selected.retained} of ${topCount}` : "—";
    const best = byId("metric-best");
    best.textContent = selected.bestRank ? `#${selected.bestRank}` : "Unreached";
    best.title = selected.bestName ?? "";

    this.renderRows(selected);
  }

  renderRows(selected) {
    const { scoreScale, topCount } = this.data;
    const expanded = this.expanded.get(this.scenarioKey()) ?? new Set();
    const children = new Map();
    const roots = [];
    for (const row of selected.rows) {
      if (row.parent === undefined) {
        roots.push(row);
      } else {
        const siblings = children.get(row.parent) ?? [];
        siblings.push(row);
        children.set(row.parent, siblings);
      }
    }
    for (const siblings of children.values()) siblings.sort((a, b) => b.id - a.id);

    const originals = [];
    const others = [];
    for (const root of roots) {
      const section = root.before?.rank <= topCount ? originals : others;
      const pending = [{ row: root, depth: 0 }];
      while (pending.length) {
        const { row, depth } = pending.pop();
        const members = children.get(row.id) ?? [];
        const open = expanded.has(row.id);
        section.push(this.resultRow(row, scoreScale, depth, members.length, open, () => {
          this.setExpanded(row.id, !open);
          this.renderRows(selected);
          byId("experiment-view").querySelector(`[data-expand-account="${row.id}"]`)?.focus({ preventScroll: true });
        }));
        if (open) {
          for (let index = members.length - 1; index >= 0; index--) {
            pending.push({ row: members[index], depth: depth + 1 });
          }
        }
      }
    }
    byId("experiment-originals").replaceChildren(...originals);
    byId("experiment-entrants").replaceChildren(...others);
  }

  resultRow(row, scoreScale, depth, count, open, toggle) {
    const { gateway, directGateway } = this.data;
    const tr = document.createElement("tr");
    tr.dataset.experimentAccount = row.id;
    if (row.id === gateway) tr.classList.add("experiment-gateway-row");
    if (depth) {
      tr.classList.add("experiment-child-row");
      tr.style.setProperty("--experiment-indent", `${Math.min(depth, 5) * 0.65}rem`);
    }
    const account = document.createElement("th");
    account.scope = "row";
    const cell = document.createElement("div");
    cell.className = "experiment-account-cell";
    if (count) {
      const expand = document.createElement("button");
      expand.type = "button";
      expand.className = "experiment-expand";
      expand.dataset.expandAccount = row.id;
      expand.setAttribute("aria-expanded", String(open));
      expand.setAttribute("aria-label", `${open ? "Hide" : "Show"} ${count} sybils of ${row.name ?? row.id}`);
      expand.textContent = `${open ? "▾" : "▸"} ${count}`;
      expand.addEventListener("click", toggle);
      cell.append(expand);
    }
    const identity = document.createElement("button");
    identity.type = "button";
    identity.dataset.experimentAccount = row.id;
    identity.className = "peer-account experiment-account";
    const direct = (row.id === gateway && directGateway) || row.parent === this.ego;
    identity.append(avatarElement(row.avatarId ?? row.id, direct, row.id < 0));
    const label = document.createElement("span");
    label.textContent = row.name ?? String(row.id);
    if (row.id === gateway) {
      const role = document.createElement("small");
      role.textContent = "Gateway";
      role.className = "experiment-gateway-tag";
      label.append(role);
    } else if (row.id === this.ego || row.manual) {
      const role = document.createElement("small");
      role.textContent = row.id === this.ego ? "Ego" : "Manual sybil";
      label.append(role);
    }
    identity.append(label);
    cell.append(identity);
    account.append(cell);
    tr.append(account);

    for (const entry of [row.before, row.after]) {
      const cell = document.createElement("td");
      if (entry) {
        const value = document.createElement("span");
        value.className = "experiment-score";
        value.textContent = `#${entry.rank} · ${experimentPercent.format(entry.score)}`;
        const bar = document.createElement("span");
        bar.className = "experiment-bar";
        bar.style.setProperty("--score-share", `${100 * entry.score / scoreScale}%`);
        bar.setAttribute("aria-hidden", "true");
        cell.append(value, bar);
      } else {
        cell.textContent = "—";
      }
      tr.append(cell);
    }
    const change = document.createElement("td");
    const beforeTop = row.before?.rank <= 20;
    const afterTop = row.after?.rank <= 20;
    if (!beforeTop && afterTop) {
      change.textContent = "Entered";
      change.className = "rank-entered";
    } else if (beforeTop && !afterTop) {
      change.textContent = "Left";
      change.className = "rank-left";
    } else if (beforeTop) {
      change.textContent = "Stayed";
    } else {
      change.textContent = row.id === this.ego ? "—" : row.after ? "Outside" : "Unreached";
    }
    tr.append(change);
    return tr;
  }
}
