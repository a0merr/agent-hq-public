// Agent HQ refresh clock. Browsers slow or pause timers on pages that are in the background or
// covered by another window; a worker's timer keeps going, so the page still refreshes on time.
let timer = null;
onmessage = (e) => {
  clearInterval(timer);
  timer = setInterval(() => postMessage("tick"), Number(e.data) || 15000);
};
