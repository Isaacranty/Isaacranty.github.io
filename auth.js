/* Kirenga Blog: real Supabase sign-in and publishing.
   Load AFTER app.js. It replaces the demo functions. */
'use strict';

// Add a provider here ONLY after enabling it in Supabase, e.g. ['google', 'github']
var ENABLED_PROVIDERS = ['google', 'github'];

let sbAuth = null;
try {
  if (window.supabase && typeof window.supabase.createClient === 'function') {
    sbAuth = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  }
} catch (e) {
  console.warn('Supabase auth client init deferred:', e.message);
}
var SITE_URL = window.location.origin + '/';

// Remove demo sessions and stop the old local-to-cloud copy
localStorage.removeItem('kirengaCurrentUser');
localStorage.removeItem('kirengaUsers');
localStorage.setItem('kirengaMigrated', '1');

var field = id => document.getElementById(id).value.trim();

/* ── Sign up, log in, log out ─────────────────────── */
window.doSignup = async function (e) {
  e.preventDefault();
  const name = `${field('signup-fname')} ${field('signup-lname')}`.trim();
  const username = field('signup-username').replace(/^@/, '');
  const email = field('signup-email');
  const password = document.getElementById('signup-password').value;
  if (!name || !username || !email || !password) return showAlert('signup-alert', '⚠️ Please fill in all fields.', 'error');
  if (password.length < 8) return showAlert('signup-alert', '⚠️ Password must be at least 8 characters.', 'error');
  if (!document.getElementById('agree-terms').checked) return showAlert('signup-alert', '⚠️ You must agree to the terms.', 'error');
  const { data, error } = await sbAuth.auth.signUp({ email, password, options: { data: { name, username }, emailRedirectTo: SITE_URL } });
  if (error) return showAlert('signup-alert', '❌ ' + escapeHTML(error.message), 'error');
  if (data.session) closeAuth();
  else showAlert('signup-alert', '📧 Check your email and click the confirmation link, then log in.');
};

window.doLogin = async function (e) {
  e.preventDefault();
  const email = field('login-email');
  const password = document.getElementById('login-password').value;
  if (!email || !password) return showAlert('login-alert', '⚠️ Fill in all fields.', 'error');
  const { error } = await sbAuth.auth.signInWithPassword({ email, password });
  if (error) return showAlert('login-alert', '❌ ' + escapeHTML(error.message), 'error');
  document.getElementById('login-form').reset();
  closeAuth();
};

window.socialLogin = async function (provider) {
  const id = { LinkedIn: 'linkedin_oidc' }[provider] || provider.toLowerCase();
  const { error } = await sbAuth.auth.signInWithOAuth({ provider: id, options: { redirectTo: SITE_URL } });
  if (error) showAlert('login-alert', '❌ ' + escapeHTML(error.message), 'error');
};

window.logout = async function () {
  await sbAuth.auth.signOut();
  const dd = document.getElementById('user-dropdown'); if (dd) dd.hidden = true;
};

window.doForgot = async function (e) {
  e.preventDefault();
  const email = field('forgot-email');
  if (!email) return showAlert('forgot-alert', '⚠️ Please enter your email.', 'error');
  const { error } = await sbAuth.auth.resetPasswordForEmail(email, { redirectTo: SITE_URL });
  if (error) return showAlert('forgot-alert', '❌ ' + escapeHTML(error.message), 'error');
  showAlert('forgot-alert', '📧 If an account exists, a reset link has been sent.');
};

/* ── Keep the page in step with the session ───────── */
let activeUserId = null;
function applySession(session) {
  const u = session ? session.user : null;
  if ((u ? u.id : null) === activeUserId) return;
  activeUserId = u ? u.id : null;
  const meta = (u && u.user_metadata) || {};
  const name = u ? (meta.name || meta.full_name || u.email.split('@')[0]) : '';
  currentUser = u ? { id: u.id, email: u.email, name, username: meta.username || meta.user_name || name, via: u.app_metadata.provider } : null;
  updateAuthUI(); updateAllAvatars(); updateDrawerProfile(); updateCommentUI(); loadPosts();
}

if (sbAuth && sbAuth.auth) { sbAuth.auth.onAuthStateChange((event, session) => {
  SB.headers.Authorization = `Bearer ${session ? session.access_token : SUPABASE_ANON_KEY}`;
  // setTimeout avoids a Supabase deadlock inside this callback
  setTimeout(async () => {
    if (document.readyState === 'loading') await new Promise(r => document.addEventListener('DOMContentLoaded', r, { once: true }));
    applySession(session);
    if (event === 'PASSWORD_RECOVERY') {
      const password = prompt('Enter your new password (at least 8 characters):');
      if (password) {
        const { error } = await sbAuth.auth.updateUser({ password });
        alert(error ? error.message : 'Password updated.');
      }
    }
  }, 0);
});
}

/* ── Database calls that match the new rules ──────── */
SB.post = async function (table, body) {
  const writeOnly = ['newsletter', 'contact_messages', 'feedback', 'sponsorships'].includes(table);
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${table}`, {
    method: 'POST',
    headers: { ...SB.headers, Prefer: writeOnly ? 'return=minimal' : 'return=representation' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(await res.text());
  return writeOnly ? [] : res.json();
};

DB.getPosts = async function () {
  const rows = await SB.get('posts_with_reactions', 'order=created_at.desc&limit=200');
  const list = rows.map(row => {
    const p = normalisePost(row);
    if (row.status && row.status !== 'approved') p.category += ` (${row.status})`;
    return p;
  });
  try {
    const comments = (await SB.get('comments', 'order=created_at.asc&limit=1000')).map(normaliseComment);
    list.forEach(p => {
      const mine = comments.filter(c => c.postId === p.id);
      mine.forEach(c => { c.replies = mine.filter(r => r.parentId === c.id); });
      p.comments = mine.filter(c => !c.parentId).reverse();
    });
  } catch (err) { console.warn('Could not load comments', err.message); }
  return list;
};

DB.createPost = async function (post) {
  if (!currentUser) throw new Error('Please log in first.');
  const { data, error } = await sbAuth.from('posts').insert({
    title: post.title, content: post.content, category: post.category,
    tags: post.tags || [], image: post.image || null, author_id: currentUser.id,
  }).select().single();
  if (error) throw new Error(error.message);
  const saved = normalisePost(data);
  saved.category += ' (pending)';
  return saved;
};

DB.window.deletePost = async function (id) {
  const { data, error } = await sbAuth.from('posts').delete().eq('id', id).select('id');
  return !error && data.length > 0;
};

DB.incrementViews = async function (id, views = 0) {
  await sbAuth.rpc('increment_views', { pid: id });
  return views + 1;
};

DB.setReaction = async function (postId, _email, _userId, emojiKey) {
  if (!currentUser) return false;
  await sbAuth.from('reactions').delete().eq('post_id', postId).eq('user_id', currentUser.id);
  if (!emojiKey) return true;
  const { error } = await sbAuth.from('reactions').insert({ post_id: postId, user_id: currentUser.id, user_email: currentUser.id, emoji_key: emojiKey });
  return !error;
};

/* ── Publish and delete ───────────────────────────── */
let publishing = false;
window.publishPost = async function (e) {
  e.preventDefault();
  if (publishing) return;
  if (!currentUser) return showAuth('login');
  const title = field('new-title');
  const content = field('new-content');
  if (!title || !content) return showAlert('post-alert', '⚠️ Title and content are required.', 'error');
  const tags = field('new-tags').split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
  publishing = true;
  try {
    const saved = await DB.createPost({ title, content, tags, category: field('new-category'), image: currentImageData });
    posts.unshift(saved); await savePosts(); renderPosts(); updateAllSidebars(); resetForm();
    showAlert('post-alert', '✅ Submitted. It will be public once approved.');
  } catch (err) {
    showAlert('post-alert', '❌ Not published: ' + escapeHTML(err.message), 'error');
  } finally { publishing = false; }
};

window.deletePost = async function (index) {
  const post = posts[index];
  if (!post || !confirm('Delete this post permanently?')) return;
  if (!(await DB.deletePost(post.id))) return alert('You can only delete your own posts.');
  posts.splice(index, 1); await savePosts(); renderPosts(); updateAllSidebars();
};

/* ── Hide sign-in buttons that are not set up ─────── */
document.querySelectorAll('.social-btn').forEach(b => {
  if (b.closest('.social-login-grid') && !ENABLED_PROVIDERS.some(p => b.classList.contains(p))) b.style.display = 'none';
});
if (!ENABLED_PROVIDERS.length) {
  document.querySelectorAll('.social-login-grid').forEach(g => {
    g.style.display = 'none';
    const divider = g.nextElementSibling;
    if (divider && divider.classList.contains('auth-divider')) divider.style.display = 'none';
  });