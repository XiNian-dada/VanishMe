// 捕获真实底层原生环境快照（在任何伪装脚本执行前以独立脚本形式运行，避免 Manifest V3 CSP 拦截内联代码）
(function() {
  const canvasHash = (function() {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 240;
      canvas.height = 60;
      const context = canvas.getContext('2d');
      if (!context) return undefined;
      const gradient = context.createLinearGradient(0, 0, 240, 60);
      gradient.addColorStop(0, '#ff6b6b');
      gradient.addColorStop(0.5, '#4ecdc4');
      gradient.addColorStop(1, '#45b7d1');
      context.fillStyle = gradient;
      context.fillRect(0, 0, 240, 60);
      context.beginPath();
      context.arc(40, 30, 22, 0, Math.PI * 2, true);
      context.closePath();
      context.fillStyle = 'rgba(255, 255, 255, 0.4)';
      context.fill();
      context.textBaseline = 'top';
      context.font = '14px Arial, sans-serif';
      context.fillStyle = '#0f2027';
      context.fillText('VanishMe BrowserScan 🛡️', 12, 10);
      context.font = '13px monospace';
      context.fillStyle = '#2c3e50';
      context.fillText('C# ~!@#$%^&*()_+', 12, 32);
      const dataUrl = canvas.toDataURL();
      let hash = 0x811c9dc5;
      for (let index = 0; index < dataUrl.length; index++) {
        hash ^= dataUrl.charCodeAt(index);
        hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
      }
      return (hash >>> 0).toString(16).padStart(8, '0');
    } catch { return undefined; }
  })();
  (window as any).__VM_NATIVE_SNAPSHOT__ = {
    timezone: (function() {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Unknown';
      } catch {
        return 'Unknown';
      }
    })(),
    timezoneOffset: new Date().getTimezoneOffset(),
    dateString: new Date().toString(),
    language: navigator.language || 'N/A',
    languages: navigator.languages ? Array.from(navigator.languages) : [],
    intlLocale: (function() {
      try {
        return new Intl.DateTimeFormat().resolvedOptions().locale || 'N/A';
      } catch {
        return 'N/A';
      }
    })(),
    platform: navigator.platform || 'N/A',
    userAgent: navigator.userAgent || 'N/A',
    geolocationAvailable: Boolean(navigator.geolocation),
    hardwareConcurrency: navigator.hardwareConcurrency || 'N/A',
    deviceMemory: (navigator as any).deviceMemory || 'N/A',
    canvasHash
  };
})();
