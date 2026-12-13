/*
 * Supabase Auth for the browser.
 *
 * Design notes
 *  - The anon key is fetched at runtime from /api/public-config so it is never
 *    baked into a committed bundle and can be rotated without a rebuild.
 *  - The session is persisted in localStorage by supabase-js, which is what makes
 *    a browser refresh recover the signed-in state instead of logging the user out.
 *  - The access token is attached to every API call by app.js via authHeaders().
 *    The backend re-verifies it; nothing here is trusted by the server.
 *  - No service-role key, and no third-party betting integration, exists here.
 */
(() => {
  const listeners = new Set();
  const state = {
    ready: false,
    configured: false,
    client: null,
    session: null,
    user: null,
    error: null,
  };

  function emit() {
    for (const fn of listeners) {
      try { fn(snapshot()); } catch { /* a listener must not break the app */ }
    }
  }

  function snapshot() {
    return {
      ready: state.ready,
      configured: state.configured,
      authenticated: Boolean(state.session),
      user: state.user ? { id: state.user.id, email: state.user.email } : null,
      error: state.error,
    };
  }

  async function loadConfig() {
    const res = await fetch("/api/public-config", { headers: { accept: "application/json" } });
    if (!res.ok) throw new Error("Could not load runtime configuration.");
    return res.json();
  }

  let sdkPromise = null;
  function loadSdk() {
    if (sdkPromise) return sdkPromise;
    sdkPromise = import("https://esm.sh/@supabase/supabase-js@2.49.1").then((m) => m.createClient);
    return sdkPromise;
  }

  async function init() {
    try {
      const cfg = await loadConfig();
      if (!cfg.hasSupabase) {
        // Local file-backed mode: no auth, the dashboard is single-user and local.
        state.ready = true;
        state.configured = false;
        emit();
        return snapshot();
      }
      const createClient = await loadSdk();
      state.client = createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: true,
          storageKey: "aviator-sim-auth",
        },
      });

      const { data } = await state.client.auth.getSession();
      state.session = data?.session ?? null;
      state.user = state.session?.user ?? null;
      state.configured = true;
      state.ready = true;

      // Fires on sign-in, sign-out and token refresh, so the UI follows reality.
      state.client.auth.onAuthStateChange((_event, session) => {
        state.session = session ?? null;
        state.user = session?.user ?? null;
        emit();
      });

      emit();
      return snapshot();
    } catch (error) {
      state.error = error?.message || "Authentication is unavailable.";
      state.ready = true;
      emit();
      return snapshot();
    }
  }

  function authHeaders() {
    const token = state.session?.access_token;
    return token ? { authorization: `Bearer ${token}` } : {};
  }

  async function signUp(email, password, username) {
    if (!state.client) throw new Error("Authentication is not configured.");
    const { data, error } = await state.client.auth.signUp({
      email,
      password,
      options: { data: username ? { username } : undefined },
    });
    if (error) throw new Error(error.message);
    // With email confirmation enabled, no session is returned yet.
    return { needsConfirmation: !data.session };
  }

  async function signIn(email, password) {
    if (!state.client) throw new Error("Authentication is not configured.");
    const { error } = await state.client.auth.signInWithPassword({ email, password });
    if (error) throw new Error(error.message);
    return true;
  }

  async function signOut() {
    if (!state.client) return;
    await state.client.auth.signOut();
  }

  async function resetPassword(email) {
    if (!state.client) throw new Error("Authentication is not configured.");
    const { error } = await state.client.auth.resetPasswordForEmail(email, {
      redirectTo: `${location.origin}/#reset-password`,
    });
    if (error) throw new Error(error.message);
    return true;
  }

  function onChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  window.AppAuth = {
    init, snapshot, authHeaders, onChange,
    signUp, signIn, signOut, resetPassword,
    isConfigured: () => state.configured,
  };
})();
