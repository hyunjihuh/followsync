// Developer panel: knobs we tune while testing with people (saved in this browser only).
// Open it from Settings > "개발자 설정", or add ?dev to the URL.

const KEY = "fs-dev-settings";

export const DEFAULTS = {
  need: 1, // completed checks in a row before moving on
  slowAfter: 3, // loops of an unfinished step before slowing down (0 = never)
  slowRate: 0.75, // playback rate after slowing down
  noticeSec: 2, // "step done -> next" notice before moving (0 = move at once)
  handMove: 0.024, // how far fingertips may move and still count as "hands paused" (share of frame)
  mirrorOk: true, // a mirror image of the reference counts as completed
  mask: true, // cover the on-screen folding diagram
};

const FIELDS = [
  ["need", "완료 몇 번이면 다음 단계로", "number", { min: 1, max: 3, step: 1 }],
  ["slowAfter", "미완료로 몇 번 반복하면 느리게 (0 = 안 느려짐)", "number", { min: 0, max: 8, step: 1 }],
  ["slowRate", "느려질 때 배속", "select", { options: [0.5, 0.75, 1] }],
  ["noticeSec", "완료 후 이동 예고 (초, 0 = 바로 이동)", "number", { min: 0, max: 5, step: 0.5 }],
  ["handMove", "손 멈춤 민감도 (작을수록 확실히 멈춰야 찍음)", "number", { min: 0.008, max: 0.06, step: 0.004 }],
  ["mirrorOk", "거울상도 완료로 인정", "checkbox"],
  ["mask", "영상 속 도안 가리기", "checkbox"],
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
    <div class="dialog-heading"><h2>개발자 설정</h2><button class="text-button" data-close>닫기</button></div>
    <p class="settings-note">테스트하면서 조정하는 값이야. 이 브라우저에만 저장돼.</p>
    <form class="dev-form"></form>
    <div class="dev-actions"><button type="button" class="text-button" data-reset>기본값으로</button></div>`;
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
