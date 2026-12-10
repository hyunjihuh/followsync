// Developer panel: knobs we tune while testing with people (saved in this browser only).
// Open it from Settings > "Developer settings", or add ?dev to the URL.

const KEY = "fs-dev-settings";

export const DEFAULTS = {
  need: 1, // completed checks in a row before moving on
  slowAfter: 2, // loops of an unfinished step before slowing down (0 = never)
  slowRate: 0.75, // playback rate after slowing down
  trickySlow: true, // steps the analysis marks tricky (collapse, tuck, ...) start at slowRate
  noticeSec: 2, // "step done -> next" notice before moving (0 = move at once)
  handMove: 0.024, // how far fingertips may move and still count as "hands paused" (share of frame)
  mirrorOk: true, // a mirror image of the reference counts as completed
  mask: true, // cover the on-screen folding diagram
};

const FIELDS = [
  ["need", "Completed checks needed to move on", "number", { min: 1, max: 3, step: 1 }],
  ["slowAfter", "Loops of an unfinished step before slowing down (0 = never)", "number", { min: 0, max: 8, step: 1 }],
  ["slowRate", "Speed when slowed down", "select", { options: [0.5, 0.75, 1] }],
  ["trickySlow", "Start tricky steps (collapse, tuck ...) at the slower speed", "checkbox"],
  ["noticeSec", "Notice before moving on (s, 0 = move at once)", "number", { min: 0, max: 5, step: 0.5 }],
  ["handMove", "Hand-pause threshold (smaller = hands must be stiller)", "number", { min: 0.008, max: 0.06, step: 0.004 }],
  ["mirrorOk", "Accept mirror images as completed", "checkbox"],
  ["mask", "Cover the on-screen diagram", "checkbox"],
];

export function loadDev() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) || "{}") };
  } catch {
    return { ...DEFAULTS };
  }
}

function save(values) {
  try {
    localStorage.setItem(KEY, JSON.stringify(values));
  } catch {
    /* storage unavailable: keep values for this page only */
  }
}

// Build the dialog once. onChange(values) runs after every edit.
export function bindDevPanel(onChange) {
  let values = loadDev();
  const dialog = document.createElement("dialog");
  dialog.id = "devDialog";
  dialog.className = "dev-dialog";
  dialog.innerHTML = `
    <div class="dialog-heading"><h2>Developer settings</h2><button class="text-button" data-close>Close</button></div>
    <p class="settings-note">Values for tuning during tests. Saved in this browser only.</p>
    <form class="dev-form"></form>
    <div class="dev-actions"><button type="button" class="text-button" data-reset>Reset to defaults</button></div>`;
  const form = dialog.querySelector("form");

  function render() {
    form.replaceChildren(
      ...FIELDS.map(([key, label, type, opts = {}]) => {
        const row = document.createElement("label");
        row.className = "dev-row";
        const text = document.createElement("span");
        text.textContent = label;
        let input;
        if (type === "select") {
          input = document.createElement("select");
          opts.options.forEach((v) => input.append(new Option(`${v}×`, v)));
          input.value = String(values[key]);
        } else {
          input = document.createElement("input");
          input.type = type;
          Object.assign(input, opts);
          if (type === "checkbox") input.checked = values[key];
          else input.value = values[key];
        }
        input.name = key;
        input.onchange = () => {
          values = {
            ...values,
            [key]: type === "checkbox" ? input.checked : Number(input.value),
          };
          save(values);
          onChange(values);
        };
        row.append(text, input);
        return row;
      }),
    );
  }

  dialog.querySelector("[data-close]").onclick = () => dialog.close();
  dialog.querySelector("[data-reset]").onclick = () => {
    values = { ...DEFAULTS };
    save(values);
    render();
    onChange(values);
  };
  document.body.append(dialog);
  render();
  onChange(values);
  if (new URLSearchParams(location.search).has("dev")) dialog.showModal();
  return { open: () => dialog.showModal(), values: () => values };
}
