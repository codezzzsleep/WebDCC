(function () {
  var saved;
  try {
    saved = window.localStorage.getItem('wdcc:theme');
  } catch {
    saved = null;
  }
  if (saved === 'light' || saved === 'dark') {
    document.documentElement.dataset.theme = saved;
  }
})();
