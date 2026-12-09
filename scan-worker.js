/* 扫描 Worker：把星形扫描计算移出主线程（大图谱时避免卡顿）
 * 用法：new Worker('scan-worker.js')，postMessage { requestId, nodes, edges, centerId, config }
 * 返回：{ requestId, result } 或 { requestId, error }
 * 主线程侧始终有同步兜底（scan-core.js 直接调用），Worker 创建失败不影响功能。
 */
importScripts('scan-core.js');

self.onmessage = function (e) {
    var d = e.data || {};
    try {
        var result = self.KBScanCore.scanRelations(d.nodes, d.edges, d.centerId, d.config);
        self.postMessage({ requestId: d.requestId, result: result });
    } catch (err) {
        self.postMessage({ requestId: d.requestId, error: String((err && err.message) || err) });
    }
};
