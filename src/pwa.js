// PWA まわり：Service Worker の登録、更新の検出、インストールの誘導。
//
// 失敗しても本体の動作には影響させない（http:// で開いた場合や、
// Service Worker を持たないブラウザでも黙って諦める）。

/**
 * @param {object} hooks
 *   onUpdateReady(apply) 新しい版が待機状態になった。apply() で差し替えて再読み込み。
 *   onInstallable(prompt) インストール可能になった。prompt() でダイアログを出す。
 *   onInstalled()         インストールが完了した。
 */
export function setupPWA(hooks = {}) {
  setupInstallPrompt(hooks);

  if (!('serviceWorker' in navigator)) return;
  // file:// や平文 http では登録できないので試さない
  if (!self.isSecureContext) return;

  window.addEventListener('load', async () => {
    try {
      const reg = await navigator.serviceWorker.register('./sw.js', {
        scope: './',
        updateViaCache: 'none', // sw.js 自体は常に取り直す
      });

      // 既に新しい版が待機している
      if (reg.waiting && navigator.serviceWorker.controller) {
        notify(reg.waiting, hooks);
      }

      reg.addEventListener('updatefound', () => {
        const sw = reg.installing;
        if (!sw) return;
        sw.addEventListener('statechange', () => {
          // controller があるのに installed になった＝差し替え待ちの新版
          if (sw.state === 'installed' && navigator.serviceWorker.controller) {
            notify(sw, hooks);
          }
        });
      });

      // 復帰したときに更新を確認する
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') reg.update().catch(() => {});
      });

      let reloading = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (reloading) return;
        reloading = true;
        window.location.reload();
      });
    } catch (e) {
      // 登録できなくてもオンラインでは普通に動く
    }
  });
}

function notify(worker, hooks) {
  if (typeof hooks.onUpdateReady !== 'function') return;
  hooks.onUpdateReady(() => worker.postMessage('skip-waiting'));
}

function setupInstallPrompt(hooks) {
  let deferred = null;

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e;
    if (typeof hooks.onInstallable === 'function') {
      hooks.onInstallable(async () => {
        if (!deferred) return null;
        deferred.prompt();
        const { outcome } = await deferred.userChoice;
        deferred = null;
        return outcome;
      });
    }
  });

  window.addEventListener('appinstalled', () => {
    deferred = null;
    if (typeof hooks.onInstalled === 'function') hooks.onInstalled();
  });
}

/** スタンドアロン（ホーム画面から起動した状態）かどうか */
export function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches
    || window.matchMedia('(display-mode: fullscreen)').matches
    || window.navigator.standalone === true;
}
