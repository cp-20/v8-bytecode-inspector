const samples = [
  {
    name: "Warmup, optimize, deopt",
    source: `function add(a, b) {
  return a + b;
}

%PrepareFunctionForOptimization(add);

for (let i = 0; i < 10000; i++) {
  add(i, i + 1);
}

%OptimizeFunctionOnNextCall(add);
console.log("optimized", add(1, 2));

console.log("mixed", add("x", 1));`
  },
  {
    name: "Property access feedback",
    source: `function readX(value) {
  return value.x + 1;
}

%PrepareFunctionForOptimization(readX);

for (let i = 0; i < 12000; i++) {
  readX({ x: i });
}

%OptimizeFunctionOnNextCall(readX);
console.log(readX({ x: 41 }));`
  },
  {
    name: "Polymorphic call",
    source: `function callIt(fn, value) {
  return fn(value);
}

function inc(n) { return n + 1; }
function double(n) { return n * 2; }

for (let i = 0; i < 8000; i++) {
  callIt(i % 2 ? inc : double, i);
}

console.log(callIt(inc, 10));`
  }
];

const state = {
  result: null,
  selectedFunction: 0,
  selectedTab: "output",
  selectedEvent: null
};

const elements = {
  runButton: document.querySelector("#runButton"),
  sampleSelect: document.querySelector("#sampleSelect"),
  sourceEditor: document.querySelector("#sourceEditor"),
  statusText: document.querySelector("#statusText"),
  summaryText: document.querySelector("#summaryText"),
  timeline: document.querySelector("#timeline"),
  functionSelect: document.querySelector("#functionSelect"),
  bytecodeList: document.querySelector("#bytecodeList"),
  detailContent: document.querySelector("#detailContent"),
  tabs: [...document.querySelectorAll(".tab")]
};

init();

function init() {
  for (const [index, sample] of samples.entries()) {
    const option = document.createElement("option");
    option.value = String(index);
    option.textContent = sample.name;
    elements.sampleSelect.append(option);
  }

  elements.sourceEditor.value = samples[0].source;
  elements.sampleSelect.addEventListener("change", () => {
    elements.sourceEditor.value = samples[Number(elements.sampleSelect.value)].source;
  });
  elements.runButton.addEventListener("click", inspect);
  elements.functionSelect.addEventListener("change", () => {
    state.selectedFunction = Number(elements.functionSelect.value);
    render();
  });
  for (const tab of elements.tabs) {
    tab.addEventListener("click", () => {
      state.selectedTab = tab.dataset.tab;
      render();
    });
  }

  render();
}

async function inspect() {
  setBusy(true);
  setStatus("Running V8 diagnostics...", "");

  try {
    const response = await fetch("/api/inspect", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ source: elements.sourceEditor.value })
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error ?? "inspection failed");

    state.result = payload;
    state.selectedFunction = 0;
    state.selectedEvent = null;
    setStatus(
      payload.timedOut ? "Timed out" : `Finished with exit code ${payload.exitCode}`,
      `${payload.functions.length} functions · ${payload.events.length} events`
    );
  } catch (error) {
    state.result = null;
    setStatus("Inspection failed", error.message);
  } finally {
    setBusy(false);
    render();
  }
}

function render() {
  renderFunctions();
  renderTimeline();
  renderBytecode();
  renderTabs();
}

function renderFunctions() {
  elements.functionSelect.replaceChildren();
  const functions = state.result?.functions ?? [];

  if (functions.length === 0) {
    const option = document.createElement("option");
    option.textContent = "No bytecode yet";
    elements.functionSelect.append(option);
    elements.functionSelect.disabled = true;
    return;
  }

  elements.functionSelect.disabled = false;
  functions.forEach((fn, index) => {
    const option = document.createElement("option");
    option.value = String(index);
    option.textContent = fn.name;
    option.selected = index === state.selectedFunction;
    elements.functionSelect.append(option);
  });
}

function renderTimeline() {
  elements.timeline.replaceChildren();
  const events = state.result?.events ?? [];

  if (events.length === 0) {
    elements.timeline.append(emptyNode("Run a sample to see parse, bytecode, optimization, and deopt events."));
    return;
  }

  events.forEach((event, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `timeline-event ${event.type}`;
    if (state.selectedEvent === index) button.classList.add("selected");
    button.innerHTML = `<span>${eventIcon(event.type)}</span><strong>${escapeHtml(event.label)}</strong>`;
    button.addEventListener("click", () => {
      state.selectedEvent = state.selectedEvent === index ? null : index;
      const functionIndex = state.result.functions.findIndex((fn) => fn.name === event.functionName);
      if (functionIndex >= 0) state.selectedFunction = functionIndex;
      render();
    });
    elements.timeline.append(button);
  });
}

function renderBytecode() {
  elements.bytecodeList.replaceChildren();
  const fn = state.result?.functions?.[state.selectedFunction];

  if (!fn) {
    elements.bytecodeList.append(emptyNode("Bytecode will appear here after a run."));
    return;
  }

  const selectedEvent = state.selectedEvent == null ? null : state.result.events[state.selectedEvent];

  for (const instruction of fn.bytecode) {
    const row = document.createElement("div");
    row.className = "bytecode-row";
    if (selectedEvent?.bytecodeOffset === instruction.offset) row.classList.add("highlight");

    const annotations = instruction.annotations
      .map((annotation) => `<span class="badge ${annotation.type}">${escapeHtml(annotation.label)}</span>`)
      .join("");

    row.innerHTML = `
      <span class="offset">${instruction.offset}</span>
      <span class="opcode">${escapeHtml(instruction.opcode)}</span>
      <span class="operands">${escapeHtml(instruction.operands.join(" "))}</span>
      <span class="annotations">${annotations}</span>
    `;
    elements.bytecodeList.append(row);
  }
}

function renderTabs() {
  for (const tab of elements.tabs) {
    tab.classList.toggle("active", tab.dataset.tab === state.selectedTab);
  }

  const result = state.result;
  if (!result) {
    elements.detailContent.textContent = "Run JavaScript to inspect V8 diagnostics.";
    return;
  }

  const fn = result.functions[state.selectedFunction];
  const byType = (type) => result.events.filter((event) => event.type === type);
  const renderJson = (value) => JSON.stringify(value, null, 2);

  const views = {
    output: () => `stdout:\n${result.stdout || "(empty)"}\n\nstderr:\n${result.stderr || "(empty)"}`,
    feedback: () => fn ? renderJson(fn.feedback) : "No feedback annotations parsed yet.",
    optimization: () => renderJson(byType("optimization")),
    deopt: () => renderJson(byType("deoptimization")),
    optimized: () => fn?.optimizedCode ? renderJson(fn.optimizedCode) : "No optimized-code summary parsed for this function.",
    raw: () => result.rawLog || "(empty)"
  };

  elements.detailContent.textContent = views[state.selectedTab]();
}

function emptyNode(text) {
  const node = document.createElement("div");
  node.className = "empty";
  node.textContent = text;
  return node;
}

function setBusy(isBusy) {
  elements.runButton.disabled = isBusy;
  elements.runButton.classList.toggle("busy", isBusy);
}

function setStatus(status, summary) {
  elements.statusText.textContent = status;
  elements.summaryText.textContent = summary;
}

function eventIcon(type) {
  if (type === "bytecode-generated") return "BC";
  if (type === "optimization") return "OPT";
  if (type === "deoptimization") return "DEOPT";
  return "EVT";
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}
