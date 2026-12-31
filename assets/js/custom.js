//custom js goes here
(function(document, window) {
  var toggle = document.querySelector('.sidebar-toggle');
  var sidebar = document.querySelector('#sidebar');
  var checkbox = document.querySelector('#sidebar-checkbox');
  if (!toggle || !sidebar || !checkbox) { return; }

  // On a wide screen the drawer fits in the margin beside the centred reading
  // column, so open it by default. Its state still lives in the checkbox (the
  // hamburger keeps working); a collapse the user asked for is remembered.
  // 1500px is where the 14rem drawer clears the column *and* the home button
  // that hangs off the column's left edge on post pages.
  var wide = window.matchMedia('(min-width: 1500px)');
  var STORAGE_KEY = 'sidebar-collapsed';

  function storedCollapsed() {
    try { return window.localStorage.getItem(STORAGE_KEY) === '1'; }
    catch (e) { return false; }
  }

  function remember() {
    if (!wide.matches) { return; }
    try {
      if (checkbox.checked) {
        window.localStorage.removeItem(STORAGE_KEY);
      } else {
        window.localStorage.setItem(STORAGE_KEY, '1');
      }
    } catch (e) { /* storage unavailable: the drawer just reopens next time */ }
  }

  function applyWidth() {
    checkbox.checked = wide.matches ? !storedCollapsed() : false;
  }

  // Only act when the viewport actually crosses the breakpoint: a plain resize
  // on a narrow window must not close a drawer the user opened by hand.
  var lastWide = wide.matches;

  function onWidthChange() {
    if (wide.matches === lastWide) { return; }
    lastWide = wide.matches;
    applyWidth();
  }

  document.addEventListener('click', function(e) {
    var target = e.target;

    if (target === toggle) {
      checkbox.checked = !checkbox.checked;
      remember();
      e.preventDefault();
    } else if (checkbox.checked && !sidebar.contains(target) && !wide.matches) {
      /* click outside the sidebar when the sidebar is open */
      checkbox.checked = false;
    }
  }, false);

  window.addEventListener('resize', onWidthChange);

  if (wide.addEventListener) {
    wide.addEventListener('change', onWidthChange);
  } else if (wide.addListener) {
    wide.addListener(onWidthChange);
  }

  applyWidth();
})(document, window);

// Tag filter on the home page post list.
// Every post is embedded in the page as JSON (#post-data); picking a tag swaps
// the paginated list for the matching posts and pages them the same way the
// server-rendered list does (10 per page, see `paginate` in _config.yml).
(function(document) {
  var dataEl = document.getElementById('post-data');
  if (!dataEl) { return; }

  var posts;
  try { posts = JSON.parse(dataEl.textContent); } catch (e) { return; }

  var bar = document.getElementById('tag-filter');
  var list = document.getElementById('entries-default');
  var filtered = document.getElementById('entries-filtered');
  var pager = document.getElementById('post-pagination');
  var filteredPager = document.getElementById('filtered-pagination');
  var note = document.getElementById('tag-filter-note');
  if (!bar || !list || !filtered) { return; }

  var PAGE_SIZE = 10;
  var buttons = bar.querySelectorAll('.tag-filter-btn');
  var state = { tag: '', page: 1 };

  function categoriesOf(post) {
    if (Object.prototype.toString.call(post.categories) === '[object Array]') {
      return post.categories;
    }
    return String(post.categories || '').split(/\s+/).filter(Boolean);
  }

  function itemHtml(post) {
    var more = post.more ? ' <a href="' + post.url + '">Read more...</a>' : '';
    return '<li><a href="' + post.url + '">' +
      '<h3>' + post.title + '</h3>' +
      '<time>' + post.date + '</time>' +
      '<div>' + post.excerpt + more + '</div>' +
      '</a></li>';
  }

  // The same markup jekyll-paginate renders, so the shared pager styles fit.
  function pagerHtml(page, totalPages) {
    var out = [];
    var p;

    if (page > 1) {
      out.push('<p class="prev"><a href="#" data-page="' + (page - 1) + '">Previous</a></p>');
    } else {
      out.push('<p class="prev disabled"><span>Previous</span></p>');
    }

    out.push('<ul class="pages">');
    for (p = 1; p <= totalPages; p++) {
      if (p === page) {
        out.push('<li class="page"><span class="current-page">' + p + '</span></li>');
      } else {
        out.push('<li class="page"><a href="#" data-page="' + p + '">' + p + '</a></li>');
      }
    }
    out.push('</ul>');

    if (page < totalPages) {
      out.push('<p class="next"><a href="#" data-page="' + (page + 1) + '">Next</a></p>');
    } else {
      out.push('<p class="next disabled"><span>Next</span></p>');
    }

    return out.join('');
  }

  function apply(tag, page) {
    var i;

    for (i = 0; i < buttons.length; i++) {
      var on = buttons[i].getAttribute('data-tag') === tag;
      buttons[i].classList.toggle('is-active', on);
      buttons[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }

    state.tag = tag;
    state.page = page;

    if (!tag) {
      filtered.hidden = true;
      filtered.innerHTML = '';
      if (filteredPager) { filteredPager.hidden = true; filteredPager.innerHTML = ''; }
      list.hidden = false;
      if (pager) { pager.hidden = false; }
      if (note) { note.textContent = ''; }
      return;
    }

    var matched = posts.filter(function(post) {
      return categoriesOf(post).indexOf(tag) !== -1;
    });

    var totalPages = Math.max(1, Math.ceil(matched.length / PAGE_SIZE));
    if (page > totalPages) { page = totalPages; }
    if (page < 1) { page = 1; }
    state.page = page;

    filtered.innerHTML = matched
      .slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)
      .map(itemHtml)
      .join('');
    filtered.hidden = false;
    list.hidden = true;
    if (pager) { pager.hidden = true; }
    if (note) { note.textContent = matched.length + ' 篇'; }

    if (filteredPager) {
      filteredPager.innerHTML = totalPages > 1 ? pagerHtml(page, totalPages) : '';
      filteredPager.hidden = totalPages <= 1;
    }
  }

  function syncHash() {
    var hash = '';
    if (state.tag) {
      hash = '#tag=' + encodeURIComponent(state.tag);
      if (state.page > 1) { hash += '&page=' + state.page; }
    }
    if (window.history && window.history.replaceState) {
      window.history.replaceState(null, '', hash || (window.location.pathname + window.location.search));
    }
  }

  function stateFromHash() {
    var hash = window.location.hash.replace(/^#/, '');
    var tag = /(?:^|&)tag=([^&]*)/.exec(hash);
    var page = /(?:^|&)page=(\d+)/.exec(hash);
    return {
      tag: tag ? decodeURIComponent(tag[1]) : '',
      page: page ? parseInt(page[1], 10) : 1
    };
  }

  bar.addEventListener('click', function(e) {
    var btn = e.target.closest ? e.target.closest('.tag-filter-btn') : null;
    if (!btn) { return; }
    apply(btn.getAttribute('data-tag'), 1);
    syncHash();
  });

  if (filteredPager) {
    filteredPager.addEventListener('click', function(e) {
      var link = e.target.closest ? e.target.closest('a[data-page]') : null;
      if (!link) { return; }
      e.preventDefault();
      apply(state.tag, parseInt(link.getAttribute('data-page'), 10));
      syncHash();
      if (bar.scrollIntoView) { bar.scrollIntoView({ behavior: 'smooth', block: 'start' }); }
    });
  }

  window.addEventListener('hashchange', function() {
    var s = stateFromHash();
    apply(s.tag, s.page);
  });

  var initial = stateFromHash();
  apply(initial.tag, initial.page);
})(document);
