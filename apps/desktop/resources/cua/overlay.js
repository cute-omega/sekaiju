(() => {
  "use strict";

  const canvas = document.getElementById("overlay");
  const ctx = canvas.getContext("2d");
  let current = null;
  let animationFrame = 0;

  function resize() {
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(window.innerWidth * ratio));
    canvas.height = Math.max(1, Math.round(window.innerHeight * ratio));
  }

  function clear() {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }

  function drawArrow(x, y, kind, label) {
    const pointingDown = kind === "scroll" && label && label.startsWith("-");
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(pointingDown ? Math.PI / 2 : kind === "drag" ? 0 : -Math.PI / 2);
    ctx.beginPath();
    ctx.moveTo(18, 0);
    ctx.lineTo(48, 0);
    ctx.moveTo(36, -10);
    ctx.lineTo(48, 0);
    ctx.lineTo(36, 10);
    ctx.stroke();
    ctx.restore();
  }

  function draw(now) {
    clear();
    if (!current) return;
    const ratio = window.devicePixelRatio || 1;
    const elapsed = now - current.startedAt;
    const ttl = current.payload.ttlMs;
    if (elapsed >= ttl) {
      current = null;
      return;
    }
    const progress = Math.min(1, Math.max(0, elapsed / ttl));
    const alpha = 1 - progress;
    const { x, y, kind, label } = current.payload;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);

    // Expanding ripple plus the cursor ring.
    const rippleRadius = 10 + progress * 42;
    ctx.strokeStyle = `rgba(86, 180, 255, ${alpha * 0.85})`;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(x, y, rippleRadius, 0, Math.PI * 2);
    ctx.stroke();

    ctx.strokeStyle = `rgba(255, 255, 255, ${Math.min(1, alpha * 1.2)})`;
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(x, y, 12, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = `rgba(86, 180, 255, ${Math.min(1, alpha * 0.9)})`;
    ctx.beginPath();
    ctx.arc(x, y, 4, 0, Math.PI * 2);
    ctx.fill();

    if (kind === "drag" || kind === "scroll") {
      ctx.strokeStyle = `rgba(86, 180, 255, ${alpha})`;
      ctx.lineWidth = 2.5;
      drawArrow(x, y, kind, label);
    }

    if (label) {
      ctx.font = "600 13px 'Segoe UI', system-ui, sans-serif";
      const width = Math.ceil(ctx.measureText(label).width) + 14;
      const boxX = x + 20;
      const boxY = y - 28;
      ctx.fillStyle = `rgba(18, 24, 34, ${Math.min(0.92, alpha + 0.15)})`;
      ctx.strokeStyle = `rgba(86, 180, 255, ${alpha})`;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.roundRect(boxX, boxY, width, 24, 7);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = `rgba(242, 247, 255, ${Math.min(1, alpha + 0.2)})`;
      ctx.textBaseline = "middle";
      ctx.fillText(label, boxX + 7, boxY + 12);
    }

    animationFrame = window.requestAnimationFrame(draw);
  }

  function startAnimation() {
    if (animationFrame) window.cancelAnimationFrame(animationFrame);
    animationFrame = window.requestAnimationFrame(draw);
  }

  function receive(payload) {
    if (!payload) {
      current = null;
      if (animationFrame) window.cancelAnimationFrame(animationFrame);
      animationFrame = 0;
      clear();
      return;
    }
    current = { payload, startedAt: performance.now() };
    startAnimation();
  }

  window.addEventListener("resize", resize);
  resize();
  if (window.piComputerOverlay && typeof window.piComputerOverlay.onEvent === "function") {
    window.piComputerOverlay.onEvent(receive);
  }
})();
