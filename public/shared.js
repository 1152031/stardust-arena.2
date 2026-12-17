/**
 * 伺服器與客戶端共用的公式。
 * 以前這幾行在 server.js 和 main.js 各寫一份（還要註解「與伺服器相同」），
 * 現在只留這一份：伺服器用 require() 載入，瀏覽器用 <script> 載入成 Shared。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Shared = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const START_MASS = 20;

  const radiusOf = m => 4 * Math.sqrt(m);
  const speedOf = m => 260 * Math.pow(m / START_MASS, -0.13);
  const zoomOf = m => Math.max(0.45, 1.2 * Math.pow(START_MASS / m, 0.18));
  // 視野縮放：細胞散得越開，視野越大
  const viewZoom = (total, spread) => zoomOf(total) / (1 + spread / 1500);

  return { START_MASS, radiusOf, speedOf, viewZoom };
});
