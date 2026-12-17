/**
 * A loop that runs every screen refresh while something is happening and sleeps when nothing is: after `settle`
 * quiet refreshes it only checks every `nap` ms, so the app costs almost nothing while you sit on a paused frame.
 * `step` returns true when it did (or still has) work. Call the returned `wake` on any change to run at once.
 */
export function idleLoop(step: () => boolean, settle = 30, nap = 250) {
  let raf = 0, timer = 0, quiet = 0, stopped = false;
  const run = () => {
    raf = 0; timer = 0;
    if (stopped) return;
    quiet = step() ? 0 : quiet + 1;
    if (raf || timer) return; // the step itself woke the loop (it changed something): already scheduled once
    if (quiet > settle) timer = window.setTimeout(run, nap);
    else raf = requestAnimationFrame(run);
  };
  const wake = () => {
    quiet = 0;
    if (stopped || raf) return;
    if (timer) { clearTimeout(timer); timer = 0; }
    raf = requestAnimationFrame(run);
  };
  const stop = () => { stopped = true; cancelAnimationFrame(raf); clearTimeout(timer); };
  raf = requestAnimationFrame(run);
  return { wake, stop };
}
