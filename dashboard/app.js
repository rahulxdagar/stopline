const REFRESH_MS = 1000;
const $ = (id) => document.getElementById(id);
const STATUS = {
  RUNNING: "Rolling out",
  PAUSED: "Paused",
  HALTED: "Stopped",
  COMPLETED: "Finished",
};
const LOOK = {
  HEALTHY: { color: "--healthy", text: "healthy" },
  OFFERED: { color: "--waiting", text: "told to install" },
  INSTALLED: { color: "--waiting", text: "installed, proving itself" },
  FAILED: { color: "--failed", text: "failed" },
  SILENT: { color: "--failed", ring: true, text: "silent" },
  BACK: { color: "--healthy", ring: true, text: "back on the old version" },
};

let chosen = null;
let current = null;
let devices = [];
let grid = { columns: 1, step: 14 };

async function get(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error(`${path}: ${response.status}`);
  return response.json();
}

async function allDevices(id) {
  const found = [];
  let cursor;
  do {
    const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
    const page = await get(`/rollouts/${id}/devices${query}`);
    found.push(...page.attempts);
    cursor = page.cursor;
  } while (cursor);
  return found.sort((a, b) => a.offeredAt - b.offeredAt || (a.deviceId < b.deviceId ? -1 : 1));
}

async function refresh() {
  try {
    const { rollouts } = await get("/rollouts");
    const id = chosen ?? rollouts[0]?.id;
    showPicker(rollouts, id);
    if (id) {
      const [about, { events }, list] = await Promise.all([
        get(`/rollouts/${id}`),
        get(`/rollouts/${id}/events`),
        allDevices(id),
      ]);
      current = about.rollout;
      devices = list;
      show(about, events);
    }
    document.querySelector("main").hidden = !id;
    $("empty").hidden = Boolean(id);
  } catch (error) {
    $("empty").hidden = false;
    $("empty").textContent = `Lost the connection (${error.message}). Trying again.`;
  }
  setTimeout(refresh, REFRESH_MS);
}

function showPicker(rollouts, id) {
  const wanted = rollouts.map((r) => r.id).join();
  if ($("picker").dataset.ids !== wanted) {
    $("picker").dataset.ids = wanted;
    $("picker").replaceChildren(
      ...rollouts.map((r) => new Option(`${r.toVersion}, ${r.id}`, r.id)),
    );
  }
  $("picker").value = id ?? "";
  $("picker").hidden = rollouts.length < 2;
}

function show({ rollout, counts }, events) {
  const total = (key, rows = counts) => rows.reduce((sum, row) => sum + row[key], 0);
  const back = total("rolledBack");

  $("versions").textContent = `${rollout.fromVersion} to ${rollout.toVersion}`;
  $("status").textContent = STATUS[rollout.status];
  $("reason").textContent = rollout.statusReason;
  document.title = `${STATUS[rollout.status]} | StopLine`;
  for (const button of document.querySelectorAll("[data-action]")) {
    const allowed = { pause: "RUNNING", resume: "PAUSED" }[button.dataset.action];
    button.hidden = allowed ? rollout.status !== allowed : rollout.status === "HALTED";
  }

  const share = Math.min(100, (100 * devices.length) / rollout.fleetSize);
  const stages = rollout.policy.stages;
  $("reach").setAttribute("aria-label", `${share.toFixed(1)}% of the fleet was reached`);
  $("reach").firstElementChild.style.width = `${share}%`;
  if ($("reach").childElementCount === 1) {
    for (const percent of stages.slice(0, -1)) {
      const mark = document.createElement("b");
      mark.style.left = `${percent}%`;
      $("reach").append(mark);
    }
  }
  $("stages").replaceChildren(
    ...stages.map((percent, i) => {
      const label = document.createElement("span");
      label.style.left = i === 0 ? "0" : `${percent}%`;
      label.textContent = `Stage ${i + 1}: ${percent}%`;
      if (i === rollout.stage) label.style.color = "var(--ink)";
      return label;
    }),
  );

  // After a halt, devices confirmed back on the old version get their own tile.
  const shown = { HEALTHY: 0, WAITING: 0, FAILED: 0, SILENT: 0 };
  for (const device of devices) {
    if (device.rolledBack) continue;
    shown[device.state in shown ? device.state : "WAITING"] += 1;
  }
  $("n-healthy").textContent = shown.HEALTHY.toLocaleString();
  $("n-waiting").textContent = shown.WAITING.toLocaleString();
  $("n-failed").textContent = shown.FAILED.toLocaleString();
  $("n-silent").textContent = shown.SILENT.toLocaleString();
  $("n-back").textContent = back.toLocaleString();
  $("n-untouched").textContent = Math.max(0, rollout.fleetSize - devices.length).toLocaleString();

  $("models").replaceChildren(
    ...rollout.models.map((model) => {
      const rows = counts.filter((row) => row.model === model);
      const cells = [
        model,
        total("HEALTHY", rows),
        total("OFFERED", rows) + total("INSTALLED", rows),
        total("FAILED", rows),
        total("SILENT", rows),
      ];
      const tr = document.createElement("tr");
      for (const value of cells) tr.insertCell().textContent = value.toLocaleString();
      return tr;
    }),
  );

  $("events").replaceChildren(
    ...events.toReversed().map((event) => {
      const li = document.createElement("li");
      const time = document.createElement("time");
      time.textContent = new Date(event.at).toLocaleTimeString([], { hour12: false });
      const type = document.createElement("strong");
      type.textContent = event.type[0] + event.type.slice(1).toLowerCase();
      const what = document.createElement("span");
      what.textContent = event.reason;
      const who = document.createElement("small");
      who.textContent = event.actor === "evaluator" ? "Decided by StopLine" : `By ${event.actor}`;
      what.append(who);
      li.append(time, type, what);
      return li;
    }),
  );
  draw();
}

/** One dot per device. Shape says as much as colour: a ring means it is no longer running it. */
function draw() {
  if (!current) return;
  const canvas = $("fleet");
  const color = (name) => {
    canvas.style.color = `var(${name})`;
    return getComputedStyle(canvas).color;
  };
  const colors = new Map(
    ["--healthy", "--waiting", "--failed", "--untouched"].map((name) => [name, color(name)]),
  );
  const width = canvas.clientWidth;
  const count = Math.max(current.fleetSize, devices.length);
  const step = count > 3000 ? 9 : 14;
  const columns = Math.max(1, Math.floor(width / step));
  const height = Math.ceil(count / columns) * step;
  const scale = window.devicePixelRatio || 1;
  grid = { columns, step };
  canvas.style.height = `${height}px`;
  canvas.width = width * scale;
  canvas.height = height * scale;
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", `${devices.length} of ${count} devices were reached`);

  const pen = canvas.getContext("2d");
  pen.scale(scale, scale);
  pen.lineWidth = step > 10 ? 2 : 1.5;
  const radius = step * 0.36;
  for (let i = 0; i < count; i++) {
    const device = devices[i];
    const x = (i % columns) * step + step / 2;
    const y = Math.floor(i / columns) * step + step / 2;
    const look = device ? LOOK[device.rolledBack ? "BACK" : device.state] : null;
    pen.beginPath();
    if (look?.ring) {
      pen.arc(x, y, radius - pen.lineWidth / 2, 0, 7);
      pen.strokeStyle = colors.get(look.color);
      pen.stroke();
    } else {
      pen.arc(x, y, look ? radius : radius * 0.55, 0, 7);
      pen.fillStyle = colors.get(look?.color ?? "--untouched");
      pen.fill();
    }
  }
}

$("fleet").addEventListener("pointermove", (event) => {
  const column = Math.floor(event.offsetX / grid.step);
  const device = devices[Math.floor(event.offsetY / grid.step) * grid.columns + column];
  if (!device || column >= grid.columns) {
    $("tip").textContent = "";
    return;
  }
  const look = LOOK[device.rolledBack ? "BACK" : device.state];
  const why = device.reason ? `. ${device.reason}` : "";
  $("tip").textContent = `${device.deviceId}, ${device.model}: ${look.text}${why}`;
});
$("fleet").addEventListener("pointerleave", () => {
  $("tip").textContent = "";
});
$("picker").addEventListener("change", (event) => {
  chosen = event.target.value;
});
document.querySelector(".actions").addEventListener("click", async (event) => {
  const action = event.target.dataset?.action;
  if (!action || !current) return;
  const reason = window.prompt(`Why do you want to ${action} this rollout?`);
  if (!reason) return;
  const response = await fetch(`/rollouts/${current.id}/actions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action, reason, expectedRevision: current.revision }),
  });
  if (!response.ok) window.alert((await response.json()).error);
});
window.addEventListener("resize", draw);
refresh();
