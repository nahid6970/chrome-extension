(() => {
  let previousActive = null;
  let candidateActive = null;
  let candidateSince = 0;
  let lastName = '';
  let transitionTimer = null;

  let sending = false;

  function getMeetingKey(urlString) {
    if (!urlString) return null;
    try {
      const url = new URL(urlString);
      if (!/^meet\.google\.com$/i.test(url.hostname)) return null;
      const codeMatch = url.pathname.match(/\/([a-z]{3}-[a-z]{4}-[a-z]{3})\/?$/i);
      if (codeMatch) return codeMatch[1].toLowerCase();
      const lookupMatch = url.pathname.match(/\/lookup\/([^/]+)\/?$/i);
      if (lookupMatch) return `lookup:${lookupMatch[1].toLowerCase()}`;
      return null;
    } catch {
      return null;
    }
  }

  function isInMeeting() {
    // Treat a Meet room tab as active for its full lifetime, even if Meet rerenders
    // or hides its call controls. Handles /abc-defg-hij, /u/0/abc-defg-hij, /lookup/...
    return Boolean(getMeetingKey(location.href));
  }

  function getMeetingName() {
    const heading = document.querySelector('[data-meeting-title], [role="heading"]');
    const headingName = heading?.textContent?.trim();
    if (headingName && headingName.length < 180) return headingName;

    const title = (document.title || '').replace(/\s*[-–|]\s*Google Meet\s*$/i, '').trim();
    if (title && !/^meet\s*[-–|]/i.test(title) && !/^google meet$/i.test(title)) return title;
    const key = getMeetingKey(location.href);
    return key && !key.startsWith('lookup:') ? `Google Meet (${key})` : 'Google Meet';
  }

  function report() {
    const active = isInMeeting();
    const name = getMeetingName();
    if (active !== candidateActive) {
      candidateActive = active;
      candidateSince = Date.now();
      clearTimeout(transitionTimer);
      if (!active) {
        // Meet's controls/URL can briefly transition while its call UI rerenders.
        transitionTimer = setTimeout(report, 12000);
        return;
      }
    }

    if (!active && active !== previousActive && Date.now() - candidateSince < 12000) {
      clearTimeout(transitionTimer);
      transitionTimer = setTimeout(report, 12000 - (Date.now() - candidateSince));
      return;
    }

    if (!sending && (active !== previousActive || (active && name !== lastName))) {
      sending = true;
      chrome.runtime.sendMessage({ action: 'meetingState', active, name, url: location.href, observedAt: Date.now() })
        .then((response) => {
          if (response?.success) {
            previousActive = active;
            lastName = name;
          }
        })
        .catch(() => {})
        .finally(() => {
          sending = false;
        });
    }
  }

  report();
  new MutationObserver(report).observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['aria-label', 'data-meeting-title', 'data-call-ended']
  });
  setInterval(report, 5000);
  window.addEventListener('pageshow', report);
  window.addEventListener('popstate', report);
  window.addEventListener('hashchange', report);
})();
