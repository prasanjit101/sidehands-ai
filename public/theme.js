// The sidebar's theme (Settings > Appearance), set before the first paint: a module script runs too late for that, and a
// dark sidebar would open with a white flash. Runs again when another open sidebar changes it.
{
  const apply = () => {
    document.documentElement.dataset.theme = localStorage.getItem('theme') === 'dark' ? 'dark' : 'light';
  };
  apply();
  addEventListener('storage', apply);
}
