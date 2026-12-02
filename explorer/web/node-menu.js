function bindNodeMenu(element, findAccount, openMenu) {
  let hold;
  let suppressClick = false;

  function cancelHold() {
    clearTimeout(hold?.timer);
    hold = undefined;
  }

  element.addEventListener("contextmenu", event => {
    const id = findAccount(event);
    if (id === undefined) return;
    event.preventDefault();
    if (hold?.opened) return;
    cancelHold();
    suppressClick = event.pointerType === "touch";
    const fallback = event.target.getBoundingClientRect();
    openMenu(id, event.clientX || fallback.left, event.clientY || fallback.bottom);
  });

  element.addEventListener("pointerdown", event => {
    cancelHold();
    suppressClick = false;
    if (event.pointerType !== "touch" || !event.isPrimary) return;
    const id = findAccount(event);
    if (id === undefined) return;
    const { pointerId, clientX, clientY } = event;
    hold = { pointerId, clientX, clientY, timer: setTimeout(() => {
      hold.opened = true;
      suppressClick = true;
      openMenu(id, clientX, clientY);
    }, 500) };
  });
  element.addEventListener("pointermove", event => {
    if (hold?.pointerId === event.pointerId &&
        Math.hypot(event.clientX - hold.clientX, event.clientY - hold.clientY) > 8) cancelHold();
  });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
    element.addEventListener(type, event => {
      if (hold?.pointerId === event.pointerId) cancelHold();
    });
  }
  element.addEventListener("click", event => {
    if (suppressClick && event.detail) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);
  element.addEventListener("keydown", event => {
    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
    const id = findAccount(event);
    if (id === undefined) return;
    event.preventDefault();
    const rect = event.target.getBoundingClientRect();
    openMenu(id, rect.left, rect.bottom);
  });
}
