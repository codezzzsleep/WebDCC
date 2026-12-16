(function () {
  try {
    var saved = window.localStorage.getItem('wdcc:theme');
    if (saved === 'light' || saved === 'dark') {
      document.documentElement.dataset.theme = saved;
    }
  } catch (e) {}
})();
