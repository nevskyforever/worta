function center(element) {
  const { left, top, width, height } = element.getBoundingClientRect();
  return { x: left + width / 2, y: top + height / 2, width, height };
}

// Keep navigation separate from the undo stack and the saved map.
export function createMapViewport(mind, findNode, updateFocusButton, { workspace, savedTheme }) {
  const listeners = new AbortController();
  const expandedForNavigation = new Set();
  const centerMap = mind.toCenter.bind(mind);
  let canRestore = true;
  // Give small screens an overview on first open. Saved views, search
  // targets and the first user gesture all stop this automatic positioning.
  let observer = new ResizeObserver(automatic(() => {
    if (!canRestore) return;
    if (workspace) {
      const { clientWidth: width, clientHeight: height } = mind.container;
      if (!width || !height) return;
      const compact = width < 768 || height < 500;
      const scale = compact
        ? Math.max(0.6, Math.min(1, width / mind.nodes.offsetWidth, height / mind.nodes.offsetHeight))
        : 1;
      if (scale !== mind.scaleVal) mind.scale(scale);
    }
    centerMap();
  }));
  observer.observe(mind.container);

  function stopPositioning() {
    canRestore = false;
    observer?.disconnect();
    observer = null;
  }
  for (const event of ['pointerdown', 'wheel', 'keydown', 'touchstart']) {
    mind.el.addEventListener(event, stopPositioning, {
      capture: true, passive: true, signal: listeners.signal,
    });
  }
  mind.bus.addListener('operation', stopPositioning);
  mind.bus.addListener('expandNode', node => {
    expandedForNavigation.delete(node);
    stopPositioning();
  });

  // Coalesce rapid wheel/pointer events until the host polls or closes the
  // editor. No map measurement is needed when the viewport hasn't changed.
  let pendingNavigation = false;
  let positioning = false;
  function navigated() {
    if (positioning) return;
    stopPositioning();
    pendingNavigation = true;
  }
  for (const event of ['move', 'scale', 'selectNodes', 'unselectNodes']) {
    mind.bus.addListener(event, navigated);
  }
  // Centering (toolbar, F1 and branch focus) doesn't emit a move event.
  mind.toCenter = () => {
    centerMap();
    navigated();
  };
  function takeNavigation() {
    if (!pendingNavigation) return null;
    // Arrow keys may scroll to the selection over several polls. Record
    // the final frame as well, even when the editor stays open and idle.
    pendingNavigation = mind.map.style.transition.startsWith('transform');
    return capture();
  }
  function automatic(action) {
    return value => {
      positioning = true;
      try {
        return action(value);
      } finally {
        positioning = false;
      }
    };
  }

  function topic(id) {
    return mind.nodes.querySelector('me-tpc[data-nodeid="' + CSS.escape('me' + id) + '"]');
  }

  function openPath(id) {
    const node = findNode(id);
    if (!node) return null;
    let changed = false;
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (parent.expanded !== false) continue;
      expandedForNavigation.add(parent);
      parent.expanded = true;
      changed = true;
    }
    if (changed) mind.refresh();
    return topic(id);
  }

  function position(anchor, x, y) {
    // Mind Elixir's animated scroll ignores a second request during a move
    // and clamps travel to the tree bounds, excluding distant free nodes.
    // Measure the actual topic after layout, including branch mode and zoom.
    const align = () => {
      if (observer !== tracking || !mind.nodes.contains(anchor)) return;
      const screen = center(mind.container);
      if (!screen.width || !screen.height) return;
      mind.map.style.transition = 'none';
      centerMap();
      const origin = new DOMMatrixReadOnly(mind.map.style.transform);
      const target = center(anchor);
      const dx = origin.m41 + screen.x - target.x - x * mind.scaleVal;
      const dy = origin.m42 + screen.y - target.y - y * mind.scaleVal;
      mind.map.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(${mind.scaleVal})`;
    };
    // The iframe can start hidden. Follow late layout and image size changes
    // only until the first manual pan, zoom, edit or selection.
    const tracking = new ResizeObserver(align);
    observer = tracking;
    align();
    tracking.observe(mind.container);
    tracking.observe(mind.nodes);
    tracking.observe(anchor);
  }

  function select(anchor) {
    mind.clearSelection();
    mind.selectNodes([anchor]);
  }

  function applyHistory(action) {
    // History replaces the full tree. In focus mode Mind Elixir would replace
    // just the displayed branch and keep serializing the old tree instead.
    const branchId = mind.isFocusMode ? mind.nodeData.id : null;
    if (branchId) mind.cancelFocus();
    mind[action]();
    if (!branchId) return;
    const branch = topic(branchId);
    if (branch?.nodeObj.parent && !branch.nodeObj.parent.parent && !branch.nodeObj.nfprogressEmptyStageMap) {
      const selectedId = mind.currentNode?.nodeObj.id;
      mind.focusNode(branch);
      const selected = selectedId && topic(selectedId);
      if (selected) select(selected);
    }
    updateFocusButton?.();
  }

  function reveal(id) {
    pendingNavigation = false;
    stopPositioning();
    if (mind.isFocusMode && !findNode(id)) {
      mind.cancelFocus();
      updateFocusButton?.();
    }
    const anchor = openPath(id);
    if (!anchor) return false;
    select(anchor);
    position(anchor, 0, 0);
    mind.container.focus({ preventScroll: true });
    return true;
  }

  function restore(view) {
    if (!canRestore) return;
    stopPositioning();
    if (view.nodeId && !findNode(view.nodeId)) return;
    if (view.branchId) {
      const branch = openPath(view.branchId);
      if (!branch?.nodeObj.parent || branch.nodeObj.nfprogressEmptyStageMap) return;
      mind.focusNode(branch);
      updateFocusButton?.();
    }
    const anchor = openPath(view.nodeId || mind.nodeData.id);
    if (!anchor) return;
    mind.scale(view.scale);
    if (view.nodeId) select(anchor);
    position(anchor, view.x, view.y);
  }

  function capture() {
    const screen = center(mind.container);
    if (!screen.width || !screen.height) return null;
    const selected = mind.currentNode;
    const nodeId = selected && mind.nodes.contains(selected) ? selected.nodeObj.id : null;
    const anchor = nodeId ? selected : topic(mind.nodeData.id);
    if (!anchor) return null;
    const target = center(anchor);
    return {
      x: (screen.x - target.x) / mind.scaleVal,
      y: (screen.y - target.y) / mind.scaleVal,
      scale: mind.scaleVal,
      nodeId,
      branchId: mind.isFocusMode ? mind.nodeData.id : null,
    };
  }

  function serialize() {
    // The local appearance, search expansion and focused branch are view state.
    const direction = mind.direction;
    const displayTheme = mind.theme;
    const temporary = [...expandedForNavigation].filter(node => node.expanded === true);
    try {
      for (const node of temporary) node.expanded = false;
      if (mind.isFocusMode) mind.direction = mind.tempDirection;
      mind.theme = savedTheme;
      return mind.getDataString();
    } finally {
      for (const node of temporary) node.expanded = true;
      mind.direction = direction;
      mind.theme = displayTheme;
    }
  }

  function dispose() {
    stopPositioning();
    listeners.abort();
  }
  return { capture, takeNavigation, restore: automatic(restore), reveal: automatic(reveal), applyHistory, serialize, stopPositioning, dispose };
}
