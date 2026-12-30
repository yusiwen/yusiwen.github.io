//custom js goes here
(function(document) {
  var toggle = document.querySelector('.sidebar-toggle');
  var sidebar = document.querySelector('#sidebar');
  var checkbox = document.querySelector('#sidebar-checkbox');

  document.addEventListener('click', function(e) {
    var target = e.target;

    if (target === toggle) {
      checkbox.checked = !checkbox.checked;
      e.preventDefault();
    } else if (checkbox.checked && !sidebar.contains(target)) {
      /* click outside the sidebar when sidebar is open */
      checkbox.checked = false;
    }
  }, false);
})(document);

// Tag filter on the home page post list.
// Every post is embedded in the page as JSON (#post-data); picking a tag swaps
// the paginated list for the matching posts, since pagination only applies to
// the unfiltered "全部" view.
(function(document) {
  var dataEl = document.getElementById('post-data');
  if (!dataEl) { return; }

  var posts;
  try { posts = JSON.parse(dataEl.textContent); } catch (e) { return; }

  var bar = document.getElementById('tag-filter');
  var list = document.getElementById('entries-default');
  var filtered = document.getElementById('entries-filtered');
  var pager = document.getElementById('post-pagination');
  var note = document.getElementById('tag-filter-note');
  if (!bar || !list || !filtered) { return; }

  var buttons = bar.querySelectorAll('.tag-filter-btn');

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

  function select(tag) {
    var i;
    for (i = 0; i < buttons.length; i++) {
      var on = buttons[i].getAttribute('data-tag') === tag;
      buttons[i].classList.toggle('is-active', on);
      buttons[i].setAttribute('aria-pressed', on ? 'true' : 'false');
    }

    if (!tag) {
      filtered.hidden = true;
      filtered.innerHTML = '';
      list.hidden = false;
      if (pager) { pager.hidden = false; }
      if (note) { note.textContent = ''; }
      return;
    }

    var matched = posts.filter(function(post) {
      return categoriesOf(post).indexOf(tag) !== -1;
    });

    filtered.innerHTML = matched.map(itemHtml).join('');
    filtered.hidden = false;
    list.hidden = true;
    if (pager) { pager.hidden = true; }
    if (note) { note.textContent = matched.length + ' 篇'; }
  }

  bar.addEventListener('click', function(e) {
    var btn = e.target.closest ? e.target.closest('.tag-filter-btn') : null;
    if (!btn) { return; }
    var tag = btn.getAttribute('data-tag');
    select(tag);
    if (window.history && window.history.replaceState) {
      window.history.replaceState(null, '', tag
        ? '#tag=' + encodeURIComponent(tag)
        : window.location.pathname + window.location.search);
    }
  });

  function tagFromHash() {
    var match = /^#tag=(.*)$/.exec(window.location.hash);
    return match ? decodeURIComponent(match[1]) : '';
  }

  window.addEventListener('hashchange', function() { select(tagFromHash()); });

  select(tagFromHash());
})(document);
