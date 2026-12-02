/* ============================================================
   StudyForged — Ray-Traced Liquid Glass Engine
   3D SDF raymarching, Snell refraction, Total Internal Reflection
   border caustics, chromatic dispersion, and damped spring physics
   adapted from MuhammadaliMS/liquid-glass (MIT License, Copyright (c) 2026 zerowing).

   Multi-surface hybrid dual-layer architecture for live scrolling PWA DOM:
   1. Live-DOM Refraction Layer: CPU-computed per-surface 3D ray-traced
      Snell + TIR displacement map driving a 3-channel sRGB SVG
      <feDisplacementMap> backdrop-filter (Chromium) with frosted CSS fallback.
   2. Transparent WebGL 3D Glass Surface: real-time raymarched 3D SDF
      (outer pill + optional smooth-min blended active droplet lens)
      rendering Fresnel rims, softbox reflections, pointer liquid bulge,
      TIR border caustics & dispersion, specular glints, and contact shadow.

   Active surfaces (within 5 total WebGL contexts):
   - Main view: #bottomNav, #aiSearchBar > .ai-search-inner
   - Ask AI page (lazy on .open, sleeps on close):
     .ai-page-header, .ai-mode-bar (with active droplet), .ai-input-bar
   ============================================================ */
(function () {
  'use strict';

  var GLASS_IOR = 1.48;
  var RAY_CAMERA = 780;
  var RAY_BACK = -165;
  var SINK_THRESH = 0.001;
  var SVG_NS = 'http://www.w3.org/2000/svg';

  function clamp(value, minimum, maximum) {
    return Math.min(maximum, Math.max(minimum, value));
  }

  /** Frame-rate-independent damped spring integrator (ported from panes.ts). */
  function stepSpring(value, velocity, target, deltaSeconds, stiffness, damping) {
    var duration = clamp(Number.isFinite(deltaSeconds) ? deltaSeconds : 0, 0, 1 / 12);
    var steps = Math.max(1, Math.ceil(duration / (1 / 240)));
    var dt = duration / steps;
    var position = value;
    var speed = velocity;
    var k = stiffness === undefined ? 420 : stiffness;
    var c = damping === undefined ? 18 : damping;
    for (var i = 0; i < steps; i++) {
      speed += ((target - position) * k - speed * c) * dt;
      position += speed * dt;
    }
    return [position, speed];
  }

  /* A glass canvas is composited by the browser at the device ratio: whenever the
     backing store is smaller, every rim is upscaled and its rounded edges turn into
     visible stair-steps (worst on a 3x phone while the nav droplet expands). Render
     at the device ratio, bounded by a total-pixel budget, and let only a surface that
     sustains slow frames drop a tier — v0.6.85's 1.25 stays the floor. */
  var GLASS_MAX_DPR = 3;
  var GLASS_PIXEL_BUDGET = 2200000;
  var GLASS_DPR_FLOOR = 1.25;
  var GLASS_QUALITY_STEPS = [1, 0.8, 0.66, 0.5];
  var GLASS_SLOW_FRAME_MS = 28;
  var GLASS_SLOW_FRAME_MIN = 8;
  var GLASS_SLOW_TIME_MS = 700;

  function glassPixelRatio(cssWidth, cssHeight, qualityStep) {
    var device = window.devicePixelRatio || 1;
    var fit = Math.sqrt(GLASS_PIXEL_BUDGET / Math.max(1, cssWidth * cssHeight));
    var full = Math.min(device, GLASS_MAX_DPR, Math.max(1, fit));
    var tier = GLASS_QUALITY_STEPS[clamp(qualityStep || 0, 0, GLASS_QUALITY_STEPS.length - 1)];
    return Math.max(Math.min(device, GLASS_DPR_FLOOR), full * tier);
  }

  /** Per-surface frame budget: steps resolution down only on sustained misses. */
  function createGlassQualityBudget() {
    var step = 0;
    var slowFrames = 0;
    var slowMs = 0;
    return {
      step: function () {
        return step;
      },
      sample: function (frameMs) {
        if (frameMs > GLASS_SLOW_FRAME_MS) {
          slowFrames++;
          slowMs += frameMs;
        } else {
          slowFrames = Math.max(0, slowFrames - 1);
          slowMs = Math.max(0, slowMs - frameMs);
        }
        if (step >= GLASS_QUALITY_STEPS.length - 1 || slowFrames < GLASS_SLOW_FRAME_MIN || slowMs < GLASS_SLOW_TIME_MS) {
          return false;
        }
        step++;
        slowFrames = 0;
        slowMs = 0;
        return true;
      }
    };
  }

  /** Detect whether Chromium's SVG url() backdrop-filter pipeline is supported. */
  var isCoarseDevice = typeof window !== 'undefined' && typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches;

  function supportsSvgBackdropRefraction() {
    if (isCoarseDevice) return false;
    if (typeof CSS === 'undefined' || typeof CSS.supports !== 'function') return false;
    var hasBackdrop = CSS.supports('backdrop-filter', 'blur(1px)') || CSS.supports('-webkit-backdrop-filter', 'blur(1px)');
    if (!hasBackdrop) return false;
    var ua = navigator.userAgent || '';
    var isBlink = /Chrome|Chromium|Edg|OPR|Brave|CriOS|SamsungBrowser/i.test(ua) && !/Firefox|FxiOS/i.test(ua);
    var isSafariOnly = /Safari/i.test(ua) && !/Chrome|Chromium|Edg|OPR|Brave|CriOS|Android/i.test(ua);
    return isBlink && !isSafariOnly;
  }

  /* ------------------------------------------------------------
     Layer 1: Exact 3D SDF + Snell + TIR Displacement Map Builder
     ------------------------------------------------------------ */
  function sdRoundedBox2D(px, py, hw, hh, r) {
    var qx = Math.abs(px) - hw + r;
    var qy = Math.abs(py) - hh + r;
    var ax = qx > 0 ? qx : 0;
    var ay = qy > 0 ? qy : 0;
    return Math.min(qx > qy ? qx : qy, 0) + Math.sqrt(ax * ax + ay * ay) - r;
  }

  function buildRayTracedDisplacementURL(width, height, radius, maxDisp) {
    // Render displacement map at 0.5x scale (up to 180px wide) — CSS feImage scales smoothly while cutting CPU raymarch cost ~10x.
    var scale = Math.min(0.5, 180 / Math.max(width, 1));
    var W = Math.max(36, Math.round(width * scale));
    var H = Math.max(20, Math.round(height * scale));
    var coordScale = W / Math.max(width, 1);
    var hw = W * 0.5;
    var hh = H * 0.5;
    var r = Math.min(radius * coordScale, hw, hh);
    var scaledMaxDisp = Math.max(2, maxDisp * coordScale);
    var halfDepth = Math.min(18 * coordScale, hh * 0.58);
    var rounding = Math.min(11 * coordScale, hh * 0.36);
    var domeHeight = 2.6 * coordScale;
    var rx = Math.max(hw, 12);
    var ry = Math.max(hh, 12);
    var invRx2 = 1.0 / (rx * rx);
    var invRy2 = 1.0 / (ry * ry);

    var offCanvas = document.createElement('canvas');
    offCanvas.width = W;
    offCanvas.height = H;
    var ctx = offCanvas.getContext('2d');
    if (!ctx) return null;

    var img = ctx.createImageData(W, H);
    var data = img.data;

    // Flat scratch registers avoid per-step heap array allocations and GC pauses.
    var sgD = 0, sgGx = 0, sgGy = 0, sgGz = 0;
    var rOx = 0, rOy = 0, rOz = 0;

    function evalSolid(px, py, pz) {
      var d2 = sdRoundedBox2D(px, py, hw, hh, r);
      var eps = 0.5;
      var dx2 = sdRoundedBox2D(px + eps, py, hw, hh, r) - sdRoundedBox2D(px - eps, py, hw, hh, r);
      var dy2 = sdRoundedBox2D(px, py + eps, hw, hh, r) - sdRoundedBox2D(px, py - eps, hw, hh, r);
      var len2 = Math.sqrt(dx2 * dx2 + dy2 * dy2) + 1e-6;
      var bx = dx2 / len2;
      var by = dy2 / len2;

      var qxNorm = px / rx;
      var qyNorm = py / ry;
      var dome = domeHeight * Math.exp(-1.5 * (qxNorm * qxNorm + qyNorm * qyNorm));
      var dgx = -3.0 * dome * px * invRx2;
      var dgy = -3.0 * dome * py * invRy2;

      var qx = d2 + rounding;
      var qy = Math.abs(pz) - halfDepth - dome + rounding;
      var ox = qx > 0 ? qx : 0;
      var oy = qy > 0 ? qy : 0;
      var olen = Math.sqrt(ox * ox + oy * oy);
      var wx, wy;
      if (olen > 0.0001) {
        wx = ox / olen;
        wy = oy / olen;
      } else if (qx > qy) {
        wx = 1.0;
        wy = 0.0;
      } else {
        wx = 0.0;
        wy = 1.0;
      }
      sgD = (qx > qy ? (qx < 0 ? qx : 0) : (qy < 0 ? qy : 0)) + olen - rounding;
      var sz = pz >= 0 ? 1.0 : -1.0;
      var gx = wx * bx - wy * dgx;
      var gy = wx * by - wy * dgy;
      var gz = wy * sz;
      var glen = Math.sqrt(gx * gx + gy * gy + gz * gz) || 1.0;
      sgGx = gx / glen;
      sgGy = gy / glen;
      sgGz = gz / glen;
    }

    function tryRefract(ix, iy, iz, nx, ny, nz, eta) {
      var ndi = ix * nx + iy * ny + iz * nz;
      var k = 1.0 - eta * eta * (1.0 - ndi * ndi);
      if (k < 0.0) return false;
      var s = eta * ndi + Math.sqrt(k);
      rOx = eta * ix - s * nx;
      rOy = eta * iy - s * ny;
      rOz = eta * iz - s * nz;
      return true;
    }

    function doReflect(ix, iy, iz, nx, ny, nz) {
      var d = 2.0 * (ix * nx + iy * ny + iz * nz);
      rOx = ix - d * nx;
      rOy = iy - d * ny;
      rOz = iz - d * nz;
    }

    var cam = RAY_CAMERA * coordScale;
    var backZ = RAY_BACK * coordScale;
    var boundX = hw + 3;
    var boundY = hh + 3;
    var boundZ = halfDepth + domeHeight + 6;
    var exitLimit = 2.0 * (hw + hh) + 2.0 * halfDepth;

    for (var pyIdx = 0; pyIdx < H; pyIdx++) {
      var ly = pyIdx + 0.5 - hh;
      for (var pxIdx = 0; pxIdx < W; pxIdx++) {
        var lx = pxIdx + 0.5 - hw;
        var idx = (pyIdx * W + pxIdx) * 4;

        var rdx = lx;
        var rdy = ly;
        var rdz = -cam;
        var rlen = Math.sqrt(rdx * rdx + rdy * rdy + rdz * rdz);
        rdx /= rlen;
        rdy /= rlen;
        rdz /= rlen;

        var invX = 1.0 / (rdx + 1e-6);
        var invY = 1.0 / (rdy + 1e-6);
        var invZ = 1.0 / (rdz + 1e-6);
        var ax0 = (-boundX) * invX;
        var ax1 = (boundX) * invX;
        var ay0 = (-boundY) * invY;
        var ay1 = (boundY) * invY;
        var az0 = (-boundZ - cam) * invZ;
        var az1 = (boundZ - cam) * invZ;
        var tNear = Math.max(0.0, Math.max(Math.min(ax0, ax1), Math.min(ay0, ay1), Math.min(az0, az1)));
        var tFar = Math.min(Math.max(ax0, ax1), Math.max(ay0, ay1), Math.max(az0, az1));

        var dxOut = 0.0;
        var dyOut = 0.0;

        if (tFar >= tNear) {
          var t = tNear;
          var hit = false;
          var fx = 0, fy = 0, fz = 0;
          for (var step = 0; step < 24; step++) {
            fx = rdx * t;
            fy = rdy * t;
            fz = cam + rdz * t;
            evalSolid(fx, fy, fz);
            if (sgD < 0.14) {
              hit = true;
              break;
            }
            t += Math.max(0.12, sgD * 0.85);
            if (t > tFar) break;
          }

          if (hit && tryRefract(rdx, rdy, rdz, sgGx, sgGy, sgGz, 1.0 / GLASS_IOR)) {
            var inX = rOx, inY = rOy, inZ = rOz;
            var travel = 0.5;
            var rxPos = fx, ryPos = fy, rzPos = fz;
            for (var eStep = 0; eStep < 18; eStep++) {
              rxPos = fx + inX * travel;
              ryPos = fy + inY * travel;
              rzPos = fz + inZ * travel;
              evalSolid(rxPos, ryPos, rzPos);
              if (eStep > 1 && -sgD < 0.14) break;
              travel += Math.max(0.15, -sgD * 0.85);
              if (travel > exitLimit) break;
            }

            if (!tryRefract(inX, inY, inZ, -sgGx, -sgGy, -sgGz, GLASS_IOR)) {
              doReflect(inX, inY, inZ, sgGx, sgGy, sgGz);
              inX = rOx; inY = rOy; inZ = rOz;
              var bTravel = 0.5;
              var bxPos = rxPos, byPos = ryPos, bzPos = rzPos;
              for (var bStep = 0; bStep < 12; bStep++) {
                bxPos = rxPos + inX * bTravel;
                byPos = ryPos + inY * bTravel;
                bzPos = rzPos + inZ * bTravel;
                evalSolid(bxPos, byPos, bzPos);
                if (bStep > 1 && -sgD < 0.14) break;
                bTravel += Math.max(0.15, -sgD * 0.85);
                if (bTravel > exitLimit) break;
              }
              rxPos = bxPos; ryPos = byPos; rzPos = bzPos;
              if (!tryRefract(inX, inY, inZ, -sgGx, -sgGy, -sgGz, GLASS_IOR)) {
                doReflect(inX, inY, inZ, sgGx, sgGy, sgGz);
              }
            }

            var oz = rOz;
            if (oz > -0.18) {
              var edgeTaper = clamp(-sdRoundedBox2D(lx, ly, hw, hh, r) / 3.0, 0.0, 1.0);
              dxOut = clamp(rOx * scaledMaxDisp * 1.1 * edgeTaper, -scaledMaxDisp, scaledMaxDisp);
              dyOut = clamp(rOy * scaledMaxDisp * 1.1 * edgeTaper, -scaledMaxDisp, scaledMaxDisp);
            } else {
              var rayDist = (backZ - rzPos) / oz;
              var bgX = (rxPos + rOx * rayDist) * cam / (cam - backZ);
              var bgY = (ryPos + rOy * rayDist) * cam / (cam - backZ);
              var rawDx = bgX - lx;
              var rawDy = bgY - ly;
              var dEdge = sdRoundedBox2D(lx, ly, hw, hh, r);
              var edgeFade = clamp(-dEdge / 1.2, 0.0, 1.0);
              dxOut = clamp(rawDx * edgeFade, -scaledMaxDisp, scaledMaxDisp);
              dyOut = clamp(rawDy * edgeFade, -scaledMaxDisp, scaledMaxDisp);
            }
          }
        }

        data[idx] = clamp(Math.round(128 + (dxOut / scaledMaxDisp) * 127), 0, 255);
        data[idx + 1] = clamp(Math.round(128 + (dyOut / scaledMaxDisp) * 127), 0, 255);
        data[idx + 2] = 128;
        data[idx + 3] = 255;
      }
    }

    ctx.putImageData(img, 0, 0);
    return { url: offCanvas.toDataURL('image/png'), width: W, height: H };
  }

  function ensureSvgElement() {
    var svg = document.getElementById('sf-lg-svg');
    if (svg) return svg;
    svg = document.createElementNS(SVG_NS, 'svg');
    svg.id = 'sf-lg-svg';
    svg.setAttribute('aria-hidden', 'true');
    svg.style.cssText = 'position:fixed;width:0;height:0;overflow:hidden;pointer-events:none;left:-9999px;top:-9999px;';
    var defs = document.createElementNS(SVG_NS, 'defs');
    svg.appendChild(defs);
    document.body.appendChild(svg);
    return svg;
  }

  function ensureSvgFilter(filterId) {
    var svg = ensureSvgElement();
    var defs = svg.querySelector('defs');
    if (!defs) {
      defs = document.createElementNS(SVG_NS, 'defs');
      svg.appendChild(defs);
    }
    var filter = document.getElementById(filterId);
    if (!filter) {
      filter = document.createElementNS(SVG_NS, 'filter');
      filter.id = filterId;
      filter.setAttribute('color-interpolation-filters', 'sRGB');
      defs.appendChild(filter);
    }
    return filter;
  }

  function updateSvgDisplacementFilter(filterId, width, height, radius, maxDisp, opts) {
    var mapWidth = (opts && opts.maxMapWidth) ? Math.min(width, opts.maxMapWidth) : width;
    var map = buildRayTracedDisplacementURL(mapWidth, height, radius, maxDisp);
    if (!map) return false;
    var filter = ensureSvgFilter(filterId);
    if (!filter) return false;

    var W = String(Math.max(1, Math.round(width)));
    var H = String(Math.max(1, Math.round(height)));

    filter.setAttribute('filterUnits', 'userSpaceOnUse');
    filter.setAttribute('primitiveUnits', 'userSpaceOnUse');
    filter.setAttribute('x', '0');
    filter.setAttribute('y', '0');
    filter.setAttribute('width', W);
    filter.setAttribute('height', H);
    filter.setAttribute('color-interpolation-filters', 'sRGB');

    while (filter.firstChild) filter.removeChild(filter.firstChild);

    function el(tag, attrs) {
      var node = document.createElementNS(SVG_NS, tag);
      for (var k in attrs) {
        if (Object.prototype.hasOwnProperty.call(attrs, k)) {
          node.setAttribute(k, String(attrs[k]));
        }
      }
      return node;
    }

    filter.appendChild(el('feGaussianBlur', {
      in: 'SourceGraphic',
      stdDeviation: '1.85',
      result: 'softSrc'
    }));
    filter.appendChild(el('feImage', {
      href: map.url,
      x: '0',
      y: '0',
      width: W,
      height: H,
      preserveAspectRatio: 'none',
      result: 'dispMap'
    }));

    filter.appendChild(el('feDisplacementMap', {
      in: 'softSrc',
      in2: 'dispMap',
      scale: (maxDisp * 0.96).toFixed(2),
      xChannelSelector: 'R',
      yChannelSelector: 'G',
      result: 'dispR'
    }));
    filter.appendChild(el('feColorMatrix', {
      in: 'dispR',
      type: 'matrix',
      values: '1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0',
      result: 'chanR'
    }));

    filter.appendChild(el('feDisplacementMap', {
      in: 'softSrc',
      in2: 'dispMap',
      scale: maxDisp.toFixed(2),
      xChannelSelector: 'R',
      yChannelSelector: 'G',
      result: 'dispG'
    }));
    filter.appendChild(el('feColorMatrix', {
      in: 'dispG',
      type: 'matrix',
      values: '0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0',
      result: 'chanG'
    }));

    filter.appendChild(el('feDisplacementMap', {
      in: 'softSrc',
      in2: 'dispMap',
      scale: (maxDisp * 1.04).toFixed(2),
      xChannelSelector: 'R',
      yChannelSelector: 'G',
      result: 'dispB'
    }));
    filter.appendChild(el('feColorMatrix', {
      in: 'dispB',
      type: 'matrix',
      values: '0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0',
      result: 'chanB'
    }));

    filter.appendChild(el('feComposite', {
      in: 'chanR',
      in2: 'chanG',
      operator: 'arithmetic',
      k1: '0',
      k2: '1',
      k3: '1',
      k4: '0',
      result: 'chanRG'
    }));
    filter.appendChild(el('feComposite', {
      in: 'chanRG',
      in2: 'chanB',
      operator: 'arithmetic',
      k1: '0',
      k2: '1',
      k3: '1',
      k4: '0',
      result: 'dispRGB'
    }));
    filter.appendChild(el('feColorMatrix', {
      in: 'dispRGB',
      type: 'saturate',
      values: '1.28'
    }));

    return true;
  }

  /* ------------------------------------------------------------
     Layer 2: Transparent WebGL 3D SDF Ray-Traced Glass Surface
     ------------------------------------------------------------ */
  var VERTEX_SHADER = 'attribute vec2 a_position; void main() { gl_Position = vec4(a_position, 0.0, 1.0); }';

  var FRAGMENT_SHADER = [
    'precision highp float;',
    'uniform vec2 u_resolution;',
    'uniform vec2 u_size;',
    'uniform float u_dpr;',
    'uniform vec4 u_pill;',       // cx, cy, halfW, halfH
    'uniform float u_radius;',
    'uniform vec4 u_lens;',       // cx, cy, halfW, halfH (sliding active droplet)
    'uniform float u_lensRadius;',
    'uniform float u_lensLift;',  // vertical dome lift of droplet
    'uniform vec2 u_pointer;',    // pointer pos in canvas CSS px
    'uniform float u_pull;',      // pointer liquid bulge in px
    'uniform vec2 u_light;',      // specular studio light pos in canvas CSS px
    'uniform float u_press;',     // 0..1 active press/focus highlight
    'uniform float u_dark;',      // 0 light mode .. 1 dark mode
    '',
    'const float CAMERA = 780.0;',
    '',
    'float sdBox2(vec2 p, vec2 h, float r) {',
    '  float cr = min(r, min(h.x, h.y));',
    '  vec2 q = abs(p) - h + cr;',
    '  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - cr;',
    '}',
    '',
    'float pillOutline(vec2 p) {',
    '  float d = sdBox2(p, u_pill.zw, u_radius);',
    '  vec2 toPtr = (u_pill.xy + p) - u_pointer;',
    '  return d - u_pull * exp(-dot(toPtr, toPtr) / 1450.0);',
    '}',
    '',
    'vec3 pillField(vec2 p) {',
    '  float d = pillOutline(p);',
    '  vec2 e = vec2(0.5, 0.0);',
    '  vec2 n = vec2(pillOutline(p + e.xy) - pillOutline(p - e.xy), pillOutline(p + e.yx) - pillOutline(p - e.yx));',
    '  return vec3(d, normalize(n + 1e-6));',
    '}',
    '',
    'vec3 lensField(vec2 p, vec2 halfSize, float radius) {',
    '  float d = sdBox2(p, halfSize, radius);',
    '  vec2 e = vec2(0.5, 0.0);',
    '  vec2 n = vec2(sdBox2(p + e.xy, halfSize, radius) - sdBox2(p - e.xy, halfSize, radius),',
    '                sdBox2(p + e.yx, halfSize, radius) - sdBox2(p - e.yx, halfSize, radius));',
    '  return vec3(d, normalize(n + 1e-6));',
    '}',
    '',
    'float lensPerspectiveScale(float halfDepth) {',
    '  float lHalfZ = halfDepth * 0.36 + u_lensLift;',
    '  float lensZ = halfDepth * 0.72 + lHalfZ * 0.85;',
    '  return (CAMERA - lensZ) / CAMERA;',
    '}',
    '',
    'vec4 solid(vec3 p) {',
    '  vec2 local = p.xy - u_pill.xy;',
    '  vec3 b = pillField(local);',
    '  vec2 rad = max(u_pill.zw, vec2(20.0));',
    '  float halfDepth = min(18.0, u_pill.w * 0.58);',
    '  float rounding = min(11.0, u_pill.w * 0.36);',
    '  float dome = 2.6 * exp(-1.5 * dot(local / rad, local / rad));',
    '  vec2 domeGrad = -3.0 * dome * local / (rad * rad);',
    '  vec2 q = vec2(b.x + rounding, abs(p.z) - halfDepth - dome + rounding);',
    '  vec2 outside = max(q, 0.0);',
    '  float outLen = length(outside);',
    '  vec2 w = outLen > 0.0001 ? outside / outLen : (q.x > q.y ? vec2(1.0, 0.0) : vec2(0.0, 1.0));',
    '  float dist = min(max(q.x, q.y), 0.0) + outLen - rounding;',
    '  vec3 grad = w.x * vec3(b.yz, 0.0) + w.y * vec3(-domeGrad, sign(p.z));',
    '',
    '  if (u_lens.z > 2.0 && u_lens.w > 2.0) {',
    '    float pScale = lensPerspectiveScale(halfDepth);',
    '    vec2 lensCenter = u_pill.xy + (u_lens.xy - u_pill.xy) * pScale;',
    '    vec2 lensHalf = u_lens.zw * pScale;',
    '    float lensRad = u_lensRadius * pScale;',
    '    vec2 lLocal = p.xy - lensCenter;',
    '    vec3 lb = lensField(lLocal, lensHalf, lensRad);',
    '    vec2 lRad = max(lensHalf, vec2(14.0));',
    '    float lHalfZ = halfDepth * 0.36 + u_lensLift;',
    '    float lRound = min(9.5, lensHalf.y * 0.42);',
    '    float lDome = 4.2 * exp(-1.7 * dot(lLocal / lRad, lLocal / lRad));',
    '    vec2 lDomeGrad = -3.4 * lDome * lLocal / (lRad * lRad);',
    '    float lz = p.z - halfDepth * 0.72;',
    '    vec2 lq = vec2(lb.x + lRound, abs(lz) - lHalfZ - lDome + lRound);',
    '    vec2 lOut = max(lq, 0.0);',
    '    float lOutLen = length(lOut);',
    '    vec2 lw = lOutLen > 0.0001 ? lOut / lOutLen : (lq.x > lq.y ? vec2(1.0, 0.0) : vec2(0.0, 1.0));',
    '    float lDist = min(max(lq.x, lq.y), 0.0) + lOutLen - lRound;',
    '    vec3 lGrad = lw.x * vec3(lb.yz, 0.0) + lw.y * vec3(-lDomeGrad, sign(lz));',
    '    float k = 2.6;',
    '    float h = clamp(0.5 + 0.5 * (lDist - dist) / k, 0.0, 1.0);',
    '    dist = mix(lDist, dist, h) - k * h * (1.0 - h);',
    '    grad = mix(lGrad, grad, h);',
    '  }',
    '  return vec4(dist, normalize(grad + 1e-6));',
    '}',
    '',
    'bool enterSolid(vec3 origin, vec3 dir, out vec3 hit) {',
    '  vec3 bMin = vec3(u_pill.xy - u_pill.zw - u_pull - 8.0, -34.0);',
    '  vec3 bMax = vec3(u_pill.xy + u_pill.zw + u_pull + 8.0, 36.0);',
    '  vec3 invDir = 1.0 / (dir + vec3(1e-6));',
    '  vec3 a = (bMin - origin) * invDir;',
    '  vec3 b = (bMax - origin) * invDir;',
    '  vec3 nearB = min(a, b);',
    '  vec3 farB = max(a, b);',
    '  float tNear = max(0.0, max(max(nearB.x, nearB.y), nearB.z));',
    '  float tFar = min(min(farB.x, farB.y), farB.z);',
    '  if (tFar < tNear) return false;',
    '  float t = tNear;',
    '  for (int i = 0; i < 24; i++) {',
    '    hit = origin + dir * t;',
    '    float d = solid(hit).x;',
    '    if (d < 0.16) return true;',
    '    t += max(0.12, d * 0.85);',
    '    if (t > tFar) break;',
    '  }',
    '  return false;',
    '}',
    '',
    'vec3 exitSolid(vec3 origin, vec3 dir, out float traveled) {',
    '  float t = 0.6;',
    '  vec3 pt = origin + dir * t;',
    '  float limit = 2.0 * (u_pill.z + u_pill.w) + 44.0;',
    '  for (int i = 0; i < 18; i++) {',
    '    pt = origin + dir * t;',
    '    float d = -solid(pt).x;',
    '    if (i > 1 && d < 0.16) break;',
    '    t += max(0.16, d * 0.85);',
    '    if (t > limit) break;',
    '  }',
    '  traveled = t;',
    '  return pt;',
    '}',
    '',
    'vec3 environmentColor(vec3 dir, vec2 pixel) {',
    '  vec3 skyLight = mix(vec3(0.95, 0.92, 0.86), vec3(1.0, 0.98, 0.94), clamp(0.5 - dir.y * 0.8, 0.0, 1.0));',
    '  vec3 skyDark = mix(vec3(0.10, 0.13, 0.20), vec3(0.32, 0.42, 0.60), clamp(0.5 - dir.y * 0.8, 0.0, 1.0));',
    '  vec3 sky = mix(skyLight, skyDark, u_dark);',
    '  float softbox = exp(-pow((dir.x + 0.34) / 0.22, 2.0) - pow((dir.y + 0.56) / 0.26, 4.0));',
    '  float rimFill = exp(-pow((dir.x - 0.62) / 0.16, 2.0) - pow((dir.y - 0.12) / 0.52, 4.0));',
    '  float bottomBounce = exp(-pow((dir.y - 0.75) / 0.18, 2.0));',
    '  vec3 bounceCol = mix(vec3(1.0, 0.90, 0.78), vec3(0.55, 0.72, 1.0), u_dark);',
    '  return sky + vec3(1.0, 0.99, 0.97) * (softbox * 1.45 + rimFill * 0.48) + bounceCol * (bottomBounce * 0.32);',
    '}',
    '',
    'void main() {',
    '  vec2 uv = gl_FragCoord.xy / u_resolution;',
    '  vec2 pixel = vec2(uv.x * u_size.x, (1.0 - uv.y) * u_size.y);',
    '  vec2 pLocal = pixel - u_pill.xy;',
    '  float outerDist = pillOutline(pLocal);',
    '  if (outerDist > 16.0) {',
    '    gl_FragColor = vec4(0.0);',
    '    return;',
    '  }',
    '',
    '  vec3 origin = vec3(u_pill.xy, CAMERA);',
    '  vec3 viewRay = normalize(vec3(pLocal, -CAMERA));',
    '  vec3 front;',
    '',
    '  if (!enterSolid(origin, viewRay, front)) {',
    '    float shDist = sdBox2(pLocal - vec2(0.0, 6.5), u_pill.zw, u_radius);',
    '    float shadowAlpha = (1.0 - smoothstep(-2.0, 13.5, shDist)) * mix(0.16, 0.44, u_dark);',
    '    float contact = (1.0 - smoothstep(-1.5, 4.5, sdBox2(pLocal - vec2(0.0, 2.0), u_pill.zw, u_radius))) * mix(0.08, 0.22, u_dark);',
    '    float caust = (1.0 - smoothstep(0.0, 8.0, abs(shDist - 2.0))) * smoothstep(-4.0, 14.0, pLocal.y) * mix(0.08, 0.05, u_dark);',
    '    vec3 shCol = mix(vec3(0.12, 0.09, 0.06), vec3(0.0, 0.0, 0.02), u_dark);',
    '    vec3 caustCol = mix(vec3(1.0, 0.96, 0.88), vec3(0.75, 0.88, 1.0), u_dark);',
    '    float a = clamp(shadowAlpha + contact, 0.0, 0.65);',
    '    vec3 outCol = mix(shCol, caustCol, clamp(caust * 3.0, 0.0, 0.45));',
    '    gl_FragColor = vec4(outCol * a, a);',
    '    return;',
    '  }',
    '',
    '  vec3 normal = solid(front).yzw;',
    '  float ior = 1.48;',
    '  vec3 inside = refract(viewRay, normal, 1.0 / ior);',
    '  float pathLength = 0.0;',
    '  vec3 rear = exitSolid(front, inside, pathLength);',
    '  vec3 rearNormal = solid(rear).yzw;',
    '  vec3 outgoing = refract(inside, -rearNormal, ior);',
    '  float tirBounce = 0.0;',
    '  if (dot(outgoing, outgoing) < 0.01) {',
    '    tirBounce = 1.0;',
    '    inside = reflect(inside, rearNormal);',
    '    float secondLen = 0.0;',
    '    rear = exitSolid(rear, inside, secondLen);',
    '    pathLength += secondLen;',
    '    rearNormal = solid(rear).yzw;',
    '    outgoing = refract(inside, -rearNormal, ior);',
    '    if (dot(outgoing, outgoing) < 0.01) outgoing = reflect(inside, rearNormal);',
    '  }',
    '',
    '  float lensEdgeMask = 0.0;',
    '  float lensBodyMask = 0.0;',
    '  float lensTopRim = 0.0;',
    '  if (u_lens.z > 2.0 && u_lens.w > 2.0) {',
    '    float halfDepthM = min(18.0, u_pill.w * 0.58);',
    '    float pScaleM = lensPerspectiveScale(halfDepthM);',
    '    vec2 lensCenterM = u_pill.xy + (u_lens.xy - u_pill.xy) * pScaleM;',
    '    vec2 lensHalfM = u_lens.zw * pScaleM;',
    '    float ld = sdBox2(front.xy - lensCenterM, lensHalfM, u_lensRadius * pScaleM);',
    '    lensBodyMask = 1.0 - smoothstep(-1.5, 1.5, ld);',
    '    lensEdgeMask = 1.0 - smoothstep(0.0, 4.5, abs(ld + 1.0));',
    '    lensTopRim = lensEdgeMask * clamp(-normal.y * 0.9 + 0.4, 0.0, 1.0);',
    '  }',
    '',
    '  float grazing = 1.0 - max(dot(normal, -viewRay), 0.0);',
    '  float f0 = pow((ior - 1.0) / (ior + 1.0), 2.0);',
    '  float fresnel = f0 + (1.0 - f0) * pow(grazing, 3.2);',
    '  vec3 reflected = environmentColor(reflect(viewRay, normal), pixel);',
    '',
    '  vec3 toLight = normalize(vec3(u_light - front.xy, 360.0));',
    '  vec3 halfVec = normalize(toLight - viewRay);',
    '  float spec = pow(max(dot(normal, halfVec), 0.0), 120.0) * (0.34 + u_press * 0.36);',
    '  float broadSpec = pow(max(dot(normal, halfVec), 0.0), 22.0) * (0.10 + u_press * 0.14);',
    '',
    '  float rimFactor = smoothstep(-12.0, -0.5, outerDist);',
    '  float dispersionAngle = atan(rearNormal.y, rearNormal.x);',
    '  vec3 prism = 0.5 + 0.5 * cos(dispersionAngle + vec3(0.0, 2.094, 4.188));',
    '  vec3 causticColor = mix(vec3(1.0, 0.99, 0.96), prism, 0.28);',
    '  float tirGlow = tirBounce * (0.42 + 0.32 * rimFactor) + lensEdgeMask * (0.28 + 0.25 * grazing);',
    '',
    '  float outerCrease = 1.0 - smoothstep(0.0, 2.2, abs(outerDist + 0.75));',
    '  float topSpecularRim = clamp(-normal.y * 0.92 + 0.22, 0.0, 1.0) * (1.0 - smoothstep(0.0, 3.2, abs(outerDist + 1.6)));',
    '  float dropletCrease = lensEdgeMask * (0.48 + 0.42 * grazing);',
    '',
    '  vec3 baseVeilCol = mix(vec3(0.99, 0.975, 0.94), vec3(0.14, 0.17, 0.24), u_dark);',
    '  vec3 edgeThicknessCol = mix(vec3(0.92, 0.96, 1.0), vec3(0.45, 0.65, 0.96), u_dark);',
    '  vec3 glassColor = mix(baseVeilCol, reflected, clamp(fresnel * 1.12, 0.0, 0.90));',
    '  glassColor = mix(glassColor, edgeThicknessCol, rimFactor * 0.24);',
    '  glassColor += causticColor * tirGlow * 0.85;',
    '  glassColor += vec3(1.0, 0.995, 0.98) * (spec + broadSpec + topSpecularRim * mix(0.60, 0.64, u_dark) + lensTopRim * 0.68);',
    '  vec3 dropletTint = mix(vec3(1.0, 0.99, 0.96), vec3(0.76, 0.86, 1.0), u_dark);',
    '  glassColor = mix(glassColor, dropletTint, lensBodyMask * mix(0.50, 0.24, u_dark));',
    '  vec3 rimContour = mix(vec3(0.24, 0.20, 0.17), vec3(0.84, 0.91, 1.0), u_dark);',
    '  glassColor = mix(glassColor, rimContour, outerCrease * mix(0.28, 0.30, u_dark));',
    '  glassColor = mix(glassColor, rimContour, dropletCrease * mix(0.28, 0.38, u_dark));',
    '',
    '  float centerAlpha = mix(0.22, 0.26, u_dark) + lensBodyMask * mix(0.38, 0.22, u_dark);',
    '  float rimAlpha = clamp(fresnel * 0.84 + tirGlow * 0.60 + outerCrease * 0.42 + spec + topSpecularRim * 0.44 + dropletCrease * 0.45, 0.0, 0.88);',
    '  float alpha = clamp(max(centerAlpha, rimAlpha), 0.0, 0.92);',
    '  float coverage = smoothstep(0.6 / max(u_dpr, 1.0), -0.8 / max(u_dpr, 1.0), outerDist);',
    '  alpha *= max(coverage, step(outerDist, -1.0));',
    '',
    '  gl_FragColor = vec4(clamp(glassColor, 0.0, 1.0) * alpha, alpha);',
    '}'
  ].join('\n');

  function createShaderProgramContext(canvas, fragmentSource, uNames) {
    var gl = canvas.getContext('webgl', {
      alpha: true,
      antialias: true,
      premultipliedAlpha: true,
      powerPreference: 'low-power'
    });
    if (!gl) return null;

    function compile(type, source) {
      var shader = gl.createShader(type);
      if (!shader) return null;
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
        console.warn('liquid-glass shader compile error:', gl.getShaderInfoLog(shader));
        gl.deleteShader(shader);
        return null;
      }
      return shader;
    }

    var vs = compile(gl.VERTEX_SHADER, VERTEX_SHADER);
    var fs = compile(gl.FRAGMENT_SHADER, fragmentSource);
    if (!vs || !fs) return null;

    var program = gl.createProgram();
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      console.warn('liquid-glass program link error:', gl.getProgramInfoLog(program));
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      gl.deleteProgram(program);
      return null;
    }

    var quad = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);

    var u = {};
    for (var i = 0; i < uNames.length; i++) {
      var name = uNames[i];
      u[name] = gl.getUniformLocation(program, name) || gl.getUniformLocation(program, name + '[0]');
    }

    return {
      gl: gl,
      vs: vs,
      fs: fs,
      program: program,
      quad: quad,
      aPos: gl.getAttribLocation(program, 'a_position'),
      u: u
    };
  }

  function createSurfaceGlassWebGL(canvas, qualityStep) {
    var uNames = [
      'u_resolution', 'u_size', 'u_dpr', 'u_pill', 'u_radius',
      'u_lens', 'u_lensRadius', 'u_lensLift',
      'u_pointer', 'u_pull', 'u_light', 'u_press', 'u_dark'
    ];
    var ctx = createShaderProgramContext(canvas, FRAGMENT_SHADER, uNames);
    if (!ctx) return null;

    var gl = ctx.gl;
    var u = ctx.u;
    var cssWidth = 1;
    var cssHeight = 1;
    var dpr = 1;
    var destroyed = false;

    function resize(w, h) {
      if (destroyed) return;
      cssWidth = Math.max(1, w);
      cssHeight = Math.max(1, h);
      dpr = glassPixelRatio(cssWidth, cssHeight, qualityStep ? qualityStep() : 0);
      var pw = Math.max(1, Math.round(cssWidth * dpr));
      var ph = Math.max(1, Math.round(cssHeight * dpr));
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw;
        canvas.height = ph;
      }
    }

    function draw(state) {
      if (destroyed) return;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(ctx.program);

      gl.bindBuffer(gl.ARRAY_BUFFER, ctx.quad);
      gl.enableVertexAttribArray(ctx.aPos);
      gl.vertexAttribPointer(ctx.aPos, 2, gl.FLOAT, false, 0, 0);

      gl.uniform2f(u.u_resolution, canvas.width, canvas.height);
      gl.uniform2f(u.u_size, cssWidth, cssHeight);
      gl.uniform1f(u.u_dpr, dpr);
      gl.uniform4f(u.u_pill, state.pillCx, state.pillCy, state.pillHw, state.pillHh);
      gl.uniform1f(u.u_radius, state.radius);
      gl.uniform4f(u.u_lens, state.lensCx, state.lensCy, state.lensHw, state.lensHh);
      gl.uniform1f(u.u_lensRadius, state.lensRadius);
      gl.uniform1f(u.u_lensLift, state.lensLift);
      gl.uniform2f(u.u_pointer, state.pointerX, state.pointerY);
      gl.uniform1f(u.u_pull, state.pull);
      gl.uniform2f(u.u_light, state.lightX, state.lightY);
      gl.uniform1f(u.u_press, state.press);
      gl.uniform1f(u.u_dark, state.dark);

      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      gl.deleteBuffer(ctx.quad);
      gl.deleteShader(ctx.vs);
      gl.deleteShader(ctx.fs);
      gl.deleteProgram(ctx.program);
    }

    return { resize: resize, draw: draw, destroy: destroy };
  }

  /* ------------------------------------------------------------
     Header Multi-Item Ray-Traced 3D Liquid Glass Shader & WebGL
     (6 icons/buttons/badges in a single GPU pass)
     ------------------------------------------------------------ */
  var HEADER_FRAGMENT_SHADER = [
    'precision highp float;',
    '',
    'uniform vec2 u_resolution;',
    'uniform vec2 u_size;',
    'uniform float u_dpr;',
    'uniform int u_count;',
    'uniform vec4 u_rects[6];',
    'uniform float u_radii[6];',
    'uniform vec4 u_tints[6];',
    'uniform float u_press[6];',
    'uniform vec2 u_pointer;',
    'uniform float u_pull;',
    'uniform vec2 u_light;',
    'uniform float u_dark;',
    '',
    '#define CAMERA 780.0',
    '',
    'float sdBox2(vec2 p, vec2 halfSize, float radius) {',
    '  vec2 b = max(halfSize - radius, 0.0);',
    '  vec2 q = abs(p) - b;',
    '  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - radius;',
    '}',
    '',
    'vec3 itemField(vec2 local, vec4 rect, float radius) {',
    '  vec2 halfSize = rect.zw;',
    '  vec2 dp = (rect.xy + local) - u_pointer;',
    '  float pDist2 = dot(dp, dp);',
    '  halfSize += u_pull * 0.42 * exp(-pDist2 / 1200.0);',
    '  vec2 b = max(halfSize - radius, 0.0);',
    '  vec2 q = abs(local) - b;',
    '  vec2 s = vec2(local.x < 0.0 ? -1.0 : 1.0, local.y < 0.0 ? -1.0 : 1.0);',
    '  vec2 o = max(q, 0.0);',
    '  float oLen = length(o);',
    '  float d = oLen + min(max(q.x, q.y), 0.0) - radius;',
    '  vec2 g = oLen > 0.0001 ? s * (o / oLen) : (q.x > q.y ? vec2(s.x, 0.0) : vec2(0.0, s.y));',
    '  return vec3(d, g);',
    '}',
    '',
    'vec4 itemSolid(vec3 p, vec4 rect, float radius) {',
    '  vec2 local = p.xy - rect.xy;',
    '  vec3 b = itemField(local, rect, radius);',
    '  float minDim = max(min(rect.z, rect.w), 8.0);',
    '  vec2 rad = max(rect.zw, vec2(minDim));',
    '  float halfDepth = clamp(minDim * 0.68, 7.5, 14.5);',
    '  float rounding = clamp(minDim * 0.44, 4.5, 9.5);',
    '  float dome = clamp(minDim * 0.16, 1.5, 3.0) * exp(-1.6 * dot(local / rad, local / rad));',
    '  vec2 domeGrad = -3.2 * dome * local / (rad * rad);',
    '  vec2 q = vec2(b.x + rounding, abs(p.z) - halfDepth - dome + rounding);',
    '  vec2 outside = max(q, 0.0);',
    '  float outLen = length(outside);',
    '  vec2 w = outLen > 0.0001 ? outside / outLen : (q.x > q.y ? vec2(1.0, 0.0) : vec2(0.0, 1.0));',
    '  float dist = min(max(q.x, q.y), 0.0) + outLen - rounding;',
    '  vec3 grad = w.x * vec3(b.yz, 0.0) + w.y * vec3(-domeGrad, sign(p.z));',
    '  return vec4(dist, normalize(grad + 1e-6));',
    '}',
    '',
    'bool enterItemSolid(vec3 origin, vec3 dir, vec4 rect, float radius, out vec3 hit) {',
    '  vec3 bMin = vec3(rect.xy - rect.zw - u_pull - 6.0, -28.0);',
    '  vec3 bMax = vec3(rect.xy + rect.zw + u_pull + 6.0, 28.0);',
    '  vec3 invDir = 1.0 / (dir + vec3(1e-6));',
    '  vec3 a = (bMin - origin) * invDir;',
    '  vec3 b = (bMax - origin) * invDir;',
    '  vec3 nearB = min(a, b);',
    '  vec3 farB = max(a, b);',
    '  float tNear = max(0.0, max(max(nearB.x, nearB.y), nearB.z));',
    '  float tFar = min(min(farB.x, farB.y), farB.z);',
    '  if (tFar < tNear) return false;',
    '  float t = tNear;',
    '  for (int i = 0; i < 24; i++) {',
    '    hit = origin + dir * t;',
    '    float d = itemSolid(hit, rect, radius).x;',
    '    if (d < 0.16) return true;',
    '    t += max(0.12, d * 0.85);',
    '    if (t > tFar) break;',
    '  }',
    '  return false;',
    '}',
    '',
    'vec3 exitItemSolid(vec3 origin, vec3 dir, vec4 rect, float radius, out float traveled) {',
    '  float t = 0.5;',
    '  vec3 pt = origin + dir * t;',
    '  float limit = 2.0 * (rect.z + rect.w) + 32.0;',
    '  for (int i = 0; i < 18; i++) {',
    '    pt = origin + dir * t;',
    '    float d = -itemSolid(pt, rect, radius).x;',
    '    if (i > 1 && d < 0.16) break;',
    '    t += max(0.16, d * 0.85);',
    '    if (t > limit) break;',
    '  }',
    '  traveled = t;',
    '  return pt;',
    '}',
    '',
    'vec3 hdrEnvColor(vec3 dir) {',
    '  vec3 skyLight = mix(vec3(0.95, 0.92, 0.86), vec3(1.0, 0.985, 0.95), clamp(0.5 - dir.y * 0.8, 0.0, 1.0));',
    '  vec3 skyDark = mix(vec3(0.10, 0.13, 0.20), vec3(0.32, 0.42, 0.60), clamp(0.5 - dir.y * 0.8, 0.0, 1.0));',
    '  vec3 sky = mix(skyLight, skyDark, u_dark);',
    '  float softbox = exp(-pow((dir.x + 0.34) / 0.22, 2.0) - pow((dir.y + 0.56) / 0.26, 4.0));',
    '  float rimFill = exp(-pow((dir.x - 0.62) / 0.16, 2.0) - pow((dir.y - 0.12) / 0.52, 4.0));',
    '  float bottomBounce = exp(-pow((dir.y - 0.75) / 0.18, 2.0));',
    '  vec3 bounceCol = mix(vec3(1.0, 0.90, 0.78), vec3(0.55, 0.72, 1.0), u_dark);',
    '  return sky + vec3(1.0, 0.99, 0.97) * (softbox * 1.48 + rimFill * 0.50) + bounceCol * (bottomBounce * 0.32);',
    '}',
    '',
    'void main() {',
    '  vec2 uv = gl_FragCoord.xy / u_resolution;',
    '  vec2 pixel = vec2(uv.x * u_size.x, (1.0 - uv.y) * u_size.y);',
    '',
    '  float bestDist = 1e6;',
    '  float minShDist = 1e6;',
    '  float minContactDist = 1e6;',
    '  float minShCy = 0.0;',
    '  vec4 bestRect = vec4(0.0);',
    '  float bestRadius = 12.0;',
    '  vec4 bestTint = vec4(0.0);',
    '  vec4 bestShTint = vec4(0.0);',
    '  float bestPress = 0.0;',
    '',
    '  for (int i = 0; i < 6; i++) {',
    '    if (i >= u_count) break;',
    '    vec4 r = u_rects[i];',
    '    if (r.z < 2.0 || r.w < 2.0) continue;',
    '    float rad = u_radii[i];',
    '    float d = sdBox2(pixel - r.xy, r.zw, rad);',
    '    if (d < bestDist) {',
    '      bestDist = d;',
    '      bestRect = r;',
    '      bestRadius = rad;',
    '      bestTint = u_tints[i];',
    '      bestPress = u_press[i];',
    '    }',
    '    float sh = sdBox2(pixel - vec2(0.0, 5.0) - r.xy, r.zw, rad);',
    '    if (sh < minShDist) {',
    '      minShDist = sh;',
    '      minShCy = r.y;',
    '      bestShTint = u_tints[i];',
    '    }',
    '    float ct = sdBox2(pixel - vec2(0.0, 1.6) - r.xy, r.zw, rad);',
    '    if (ct < minContactDist) minContactDist = ct;',
    '  }',
    '',
    '  if (bestDist > 18.0) {',
    '    gl_FragColor = vec4(0.0);',
    '    return;',
    '  }',
    '',
    '  vec2 pLocal = pixel - bestRect.xy;',
    '  float outerDist = itemField(pLocal, bestRect, bestRadius).x;',
    '  vec3 origin = vec3(bestRect.xy, CAMERA);',
    '  vec3 viewRay = normalize(vec3(pLocal, -CAMERA));',
    '  vec3 front;',
    '',
    '  if (!enterItemSolid(origin, viewRay, bestRect, bestRadius, front)) {',
    '    float shAlpha = (1.0 - smoothstep(-2.0, 11.5, minShDist)) * mix(0.15, 0.44, u_dark);',
    '    float contact = (1.0 - smoothstep(-1.5, 4.0, minContactDist)) * mix(0.09, 0.24, u_dark);',
    '    float caust = (1.0 - smoothstep(0.0, 7.0, abs(minShDist - 1.5))) * smoothstep(-3.0, 12.0, pixel.y - minShCy) * mix(0.10, 0.08, u_dark);',
    '    vec3 shColBase = mix(vec3(0.12, 0.09, 0.06), vec3(0.0, 0.0, 0.02), u_dark);',
    '    vec3 shCol = mix(shColBase, bestShTint.rgb * mix(0.55, 0.35, u_dark), bestShTint.a * 0.52);',
    '    vec3 caustBase = mix(vec3(1.0, 0.96, 0.88), vec3(0.75, 0.88, 1.0), u_dark);',
    '    vec3 caustCol = mix(caustBase, mix(bestShTint.rgb, vec3(1.0, 0.92, 0.80), 0.38), bestShTint.a * 0.82);',
    '    float a = clamp(shAlpha + contact, 0.0, 0.65);',
    '    vec3 outCol = mix(shCol, caustCol, clamp(caust * (3.0 + bestShTint.a * 2.0), 0.0, 0.55));',
    '    gl_FragColor = vec4(outCol * a, a);',
    '    return;',
    '  }',
    '',
    '  vec3 normal = itemSolid(front, bestRect, bestRadius).yzw;',
    '  float ior = 1.48;',
    '  vec3 inside = refract(viewRay, normal, 1.0 / ior);',
    '  float pathLength = 0.0;',
    '  vec3 rear = exitItemSolid(front, inside, bestRect, bestRadius, pathLength);',
    '  vec3 rearNormal = itemSolid(rear, bestRect, bestRadius).yzw;',
    '  vec3 outgoing = refract(inside, -rearNormal, ior);',
    '  float tirBounce = 0.0;',
    '  if (dot(outgoing, outgoing) < 0.01) {',
    '    tirBounce = 1.0;',
    '    inside = reflect(inside, rearNormal);',
    '    float secondLen = 0.0;',
    '    rear = exitItemSolid(rear, inside, bestRect, bestRadius, secondLen);',
    '    pathLength += secondLen;',
    '    rearNormal = itemSolid(rear, bestRect, bestRadius).yzw;',
    '    outgoing = refract(inside, -rearNormal, ior);',
    '    if (dot(outgoing, outgoing) < 0.01) outgoing = reflect(inside, rearNormal);',
    '  }',
    '',
    '  float grazing = 1.0 - max(dot(normal, -viewRay), 0.0);',
    '  float f0 = pow((ior - 1.0) / (ior + 1.0), 2.0);',
    '  float fresnel = f0 + (1.0 - f0) * pow(grazing, 3.2);',
    '  vec3 reflected = hdrEnvColor(reflect(viewRay, normal));',
    '',
    '  vec3 toLight = normalize(vec3(u_light - front.xy, 340.0));',
    '  vec3 halfVec = normalize(toLight - viewRay);',
    '  float spec = pow(max(dot(normal, halfVec), 0.0), 110.0) * (0.36 + bestPress * 0.42);',
    '  float broadSpec = pow(max(dot(normal, halfVec), 0.0), 20.0) * (0.11 + bestPress * 0.16);',
    '',
    '  float rimFactor = smoothstep(-9.0, -0.4, outerDist);',
    '  float dispersionAngle = atan(rearNormal.y, rearNormal.x);',
    '  vec3 prism = 0.5 + 0.5 * cos(dispersionAngle + vec3(0.0, 2.094, 4.188));',
    '  vec3 causticColor = mix(vec3(1.0, 0.99, 0.96), prism, 0.26);',
    '  causticColor = mix(causticColor, mix(bestTint.rgb, vec3(1.0, 0.94, 0.84), 0.45), bestTint.a * 0.65);',
    '  float tirGlow = tirBounce * (0.44 + 0.34 * rimFactor);',
    '',
    '  float outerCrease = 1.0 - smoothstep(0.0, 2.0, abs(outerDist + 0.7));',
    '  float topSpecularRim = clamp(-normal.y * 0.92 + 0.24, 0.0, 1.0) * (1.0 - smoothstep(0.0, 3.0, abs(outerDist + 1.4)));',
    '',
    '  vec3 baseVeilCol = mix(vec3(0.99, 0.975, 0.945), vec3(0.15, 0.19, 0.27), u_dark);',
    '  float beer = exp(-0.022 * pathLength * (0.35 + bestTint.a));',
    '  vec3 tintedCore = bestTint.rgb * mix(0.68, 1.02, beer) + vec3(0.06, 0.025, 0.005) * (1.0 - grazing);',
    '  vec3 clearGlass = mix(baseVeilCol, reflected, clamp(fresnel * 1.15, 0.0, 0.90));',
    '  vec3 edgeThicknessCol = mix(vec3(0.92, 0.96, 1.0), vec3(0.48, 0.68, 0.98), u_dark);',
    '  clearGlass = mix(clearGlass, edgeThicknessCol, rimFactor * 0.24);',
    '  vec3 glassColor = mix(clearGlass, mix(tintedCore, reflected, clamp(fresnel * 0.66, 0.0, 0.58)), bestTint.a);',
    '',
    '  glassColor += causticColor * tirGlow * 0.85;',
    '  glassColor += vec3(1.0, 0.995, 0.98) * (spec + broadSpec + topSpecularRim * mix(0.62, 0.68, u_dark));',
    '  vec3 rimContour = mix(vec3(0.22, 0.18, 0.14), vec3(0.86, 0.92, 1.0), u_dark);',
    '  rimContour = mix(rimContour, vec3(1.0, 0.82, 0.68), bestTint.a * 0.72);',
    '  glassColor = mix(glassColor, rimContour, outerCrease * mix(0.28, 0.34, u_dark));',
    '',
    '  float clearAlpha = mix(0.25, 0.30, u_dark) + bestPress * 0.08;',
    '  float tintedAlpha = mix(0.84, 0.76, u_dark) + bestPress * 0.06;',
    '  float centerAlpha = mix(clearAlpha, tintedAlpha, bestTint.a);',
    '  float rimAlpha = clamp(fresnel * 0.86 + tirGlow * 0.62 + outerCrease * 0.44 + spec + topSpecularRim * 0.46, 0.0, 0.92);',
    '  float alpha = clamp(max(centerAlpha, rimAlpha), 0.0, 0.94);',
    '  float coverage = smoothstep(0.6 / max(u_dpr, 1.0), -0.8 / max(u_dpr, 1.0), outerDist);',
    '  alpha *= max(coverage, step(outerDist, -1.0));',
    '',
    '  gl_FragColor = vec4(clamp(glassColor, 0.0, 1.0) * alpha, alpha);',
    '}'
  ].join('\n');

  function createHeaderGlassWebGL(canvas, qualityStep) {
    var uNames = [
      'u_resolution', 'u_size', 'u_dpr', 'u_count',
      'u_rects', 'u_radii', 'u_tints', 'u_press',
      'u_pointer', 'u_pull', 'u_light', 'u_dark'
    ];
    var ctx = createShaderProgramContext(canvas, HEADER_FRAGMENT_SHADER, uNames);
    if (!ctx) return null;

    var gl = ctx.gl;
    var u = ctx.u;
    var cssWidth = 1;
    var cssHeight = 1;
    var dpr = 1;
    var destroyed = false;

    function resize(w, h) {
      if (destroyed) return;
      cssWidth = Math.max(1, w);
      cssHeight = Math.max(1, h);
      dpr = glassPixelRatio(cssWidth, cssHeight, qualityStep ? qualityStep() : 0);
      var pw = Math.max(1, Math.round(cssWidth * dpr));
      var ph = Math.max(1, Math.round(cssHeight * dpr));
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw;
        canvas.height = ph;
      }
    }

    function draw(state) {
      if (destroyed) return;
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.useProgram(ctx.program);

      gl.bindBuffer(gl.ARRAY_BUFFER, ctx.quad);
      gl.enableVertexAttribArray(ctx.aPos);
      gl.vertexAttribPointer(ctx.aPos, 2, gl.FLOAT, false, 0, 0);

      gl.uniform2f(u.u_resolution, canvas.width, canvas.height);
      gl.uniform2f(u.u_size, cssWidth, cssHeight);
      gl.uniform1f(u.u_dpr, dpr);
      gl.uniform1i(u.u_count, state.count);
      gl.uniform4fv(u.u_rects, state.rects);
      gl.uniform1fv(u.u_radii, state.radii);
      gl.uniform4fv(u.u_tints, state.tints);
      gl.uniform1fv(u.u_press, state.press);
      gl.uniform2f(u.u_pointer, state.pointerX, state.pointerY);
      gl.uniform1f(u.u_pull, state.pull);
      gl.uniform2f(u.u_light, state.lightX, state.lightY);
      gl.uniform1f(u.u_dark, state.dark);

      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      gl.deleteBuffer(ctx.quad);
      gl.deleteShader(ctx.vs);
      gl.deleteShader(ctx.fs);
      gl.deleteProgram(ctx.program);
    }

    return { resize: resize, draw: draw, destroy: destroy };
  }

  /* ------------------------------------------------------------
     Generic Ray-Traced Liquid Glass Surface Controller
     ------------------------------------------------------------ */
  var sharedMotionQuery = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  var sharedSvgSupported = supportsSvgBackdropRefraction();

  function isDarkMode() {
    return document.body.getAttribute('data-theme') === 'dark';
  }

  function attachLiquidGlassSurface(hostEl, opts) {
    if (!hostEl) return null;
    if (hostEl.dataset.lgInit === '1' && hostEl._sfLgCtrl) {
      return hostEl._sfLgCtrl;
    }
    hostEl.dataset.lgInit = '1';

    opts = opts || {};
    var id = opts.id || 'surface';
    var filterId = 'sf-lg-filter-' + id;
    var bleedX = opts.bleedX !== undefined ? opts.bleedX : 10;
    var bleedY = opts.bleedY !== undefined ? opts.bleedY : 14;
    var maxDisp = opts.maxDisp !== undefined ? opts.maxDisp : 16;
    var pullMax = opts.pullMax !== undefined ? opts.pullMax : 4.8;
    var lensSelector = opts.lensSelector || null;
    var scrubSelector = opts.scrubSelector || null;
    var focusSelector = opts.focusSelector || null;
    var lensStiffness = opts.lensStiffness !== undefined ? opts.lensStiffness : 420;
    var lensDamping = opts.lensDamping !== undefined ? opts.lensDamping : 19.5;

    hostEl.style.setProperty('--lg-bleed-x', bleedX + 'px');
    hostEl.style.setProperty('--lg-bleed-y', bleedY + 'px');

    var refractLayer = document.createElement('div');
    refractLayer.className = 'sf-lg-refract';
    refractLayer.setAttribute('aria-hidden', 'true');
    refractLayer.style.setProperty('--sf-lg-filter', 'url(#' + filterId + ')');

    var canvas = document.createElement('canvas');
    canvas.className = 'sf-lg-canvas';
    canvas.setAttribute('aria-hidden', 'true');

    var pillFallback = null;
    if (lensSelector) {
      pillFallback = document.createElement('div');
      pillFallback.className = 'sf-lg-pill-fallback';
      pillFallback.setAttribute('aria-hidden', 'true');
      hostEl.insertBefore(pillFallback, hostEl.firstChild);
      hostEl.insertBefore(canvas, pillFallback);
    } else {
      hostEl.insertBefore(canvas, hostEl.firstChild);
    }
    hostEl.insertBefore(refractLayer, canvas);
    hostEl.classList.add('sf-lg-surface', 'sf-lg-ready');

    var quality = createGlassQualityBudget();
    var renderer = createSurfaceGlassWebGL(canvas, quality.step);
    hostEl.dataset.lgWebgl = renderer ? '1' : '0';

    var useSvgRefract = sharedSvgSupported;
    hostEl.dataset.lgRefract = useSvgRefract ? 'svg' : 'css';

    canvas.addEventListener('webglcontextlost', function (e) {
      e.preventDefault();
      if (renderer) {
        renderer.destroy();
        renderer = null;
      }
      hostEl.dataset.lgWebgl = '0';
    });

    var metrics = {
      width: 320,
      height: 56,
      radius: 28,
      tabs: []
    };

    var anim = {
      lensX: 0, lensVx: 0, targetLensX: 0,
      lensY: 28,
      lensW: 60, lensVw: 0, targetLensW: 60,
      lensH: 40,
      pull: 0, pullV: 0, targetPull: 0,
      press: 0, pressV: 0, targetPress: 0,
      lightX: 100, lightVx: 0, targetLightX: 100,
      lightY: -40, lightVy: 0, targetLightY: -40,
      dark: isDarkMode() ? 1 : 0, darkV: 0, targetDark: isDarkMode() ? 1 : 0,
      pointerX: -9999,
      pointerY: -9999,
      pointerInside: false,
      pointerDown: false,
      inputFocused: false,
      scrubbing: false,
      startClientX: 0,
      scrubTargetIdx: -1,
      initialized: false
    };

    var rafId = 0;
    var lastNow = 0;
    var lastFilterKey = '';
    var sleeping = false;

    function syncFallbackPill(drawX) {
      if (!pillFallback || !lensSelector) return;
      var pw = Math.max(32, anim.lensW);
      var ph = Math.max(28, anim.lensH);
      var cx = drawX !== undefined ? drawX : anim.lensX;
      var px = cx - pw * 0.5;
      var py = anim.lensY - ph * 0.5;
      pillFallback.style.width = pw.toFixed(1) + 'px';
      pillFallback.style.height = ph.toFixed(1) + 'px';
      pillFallback.style.transform = 'translate3d(' + px.toFixed(1) + 'px, ' + py.toFixed(1) + 'px, 0)';
    }

    function measure(snap) {
      var rect = hostEl.getBoundingClientRect();
      if (rect.width < 20 || rect.height < 20) return;

      var cs = getComputedStyle(hostEl);
      var parsedR = parseFloat(cs.borderTopLeftRadius) || 28;
      metrics.width = rect.width;
      metrics.height = rect.height;
      metrics.radius = clamp(parsedR, 0, Math.min(rect.width, rect.height) * 0.5);

      if (lensSelector) {
        var btnSelector = scrubSelector || lensSelector.replace(/\.active\b/g, '');
        var tabEls = Array.from(hostEl.querySelectorAll(btnSelector));
        var activeIdx = -1;
        metrics.tabs = tabEls.map(function (tab, i) {
          var tr = tab.getBoundingClientRect();
          var relLeft = tr.left - rect.left;
          var relTop = tr.top - rect.top;
          if (tab.matches(lensSelector) || tab.classList.contains('active')) activeIdx = i;
          return {
            el: tab,
            left: relLeft,
            top: relTop,
            width: tr.width,
            height: tr.height,
            cx: relLeft + tr.width * 0.5,
            cy: relTop + tr.height * 0.5
          };
        });

        if (activeIdx < 0 && metrics.tabs.length) activeIdx = 0;
        if (activeIdx >= 0) {
          var active = metrics.tabs[activeIdx];
          anim.targetLensX = active.cx;
          anim.lensY = active.cy || metrics.height * 0.5;
          anim.targetLensW = Math.max(36, active.width - 2);
          anim.lensH = Math.max(28, active.height - 2);
          if (!anim.initialized || snap) {
            anim.lensX = anim.targetLensX;
            anim.lensW = anim.targetLensW;
            anim.lensVx = 0;
            anim.lensVw = 0;
            anim.initialized = true;
          }
        }
      } else {
        anim.initialized = true;
      }

      if (!anim.pointerInside) {
        anim.targetLightX = bleedX + metrics.width * 0.24;
        anim.targetLightY = bleedY - metrics.height * 0.35;
        if (snap) {
          anim.lightX = anim.targetLightX;
          anim.lightY = anim.targetLightY;
        }
      }

      if (renderer) {
        renderer.resize(metrics.width + bleedX * 2, metrics.height + bleedY * 2);
      }

      if (useSvgRefract) {
        var fKey = Math.round(metrics.width) + 'x' + Math.round(metrics.height) + '@' + Math.round(metrics.radius);
        if (fKey !== lastFilterKey) {
          lastFilterKey = fKey;
          var ok = updateSvgDisplacementFilter(filterId, metrics.width, metrics.height, metrics.radius, maxDisp);
          if (!ok) {
            useSvgRefract = false;
            hostEl.dataset.lgRefract = 'css';
          }
        }
      }

      if (snap) {
        anim.targetDark = isDarkMode() ? 1 : 0;
        anim.dark = anim.targetDark;
        anim.darkV = 0;
        lastNow = performance.now();
        renderFrame(true);
      } else {
        syncFallbackPill();
        scheduleFrame();
      }
    }

    function updateActiveTarget() {
      if (anim.scrubbing) return;
      if (lensSelector) {
        var btnSelector = scrubSelector || lensSelector.replace(/\.active\b/g, '');
        var tabEls = Array.from(hostEl.querySelectorAll(btnSelector));
        var idx = tabEls.findIndex(function (t) { return t.matches(lensSelector) || t.classList.contains('active'); });
        if (idx >= 0 && metrics.tabs[idx]) {
          anim.targetLensX = metrics.tabs[idx].cx;
          anim.lensY = metrics.tabs[idx].cy || metrics.height * 0.5;
          anim.targetLensW = Math.max(36, metrics.tabs[idx].width - 2);
          anim.lensH = Math.max(28, metrics.tabs[idx].height - 2);
        }
      }
      anim.targetDark = isDarkMode() ? 1 : 0;
      scheduleFrame();
    }

    function tabIndexAtClientX(clientX) {
      var rect = hostEl.getBoundingClientRect();
      var x = clientX - rect.left;
      var bestIdx = -1;
      var bestDist = Infinity;
      for (var i = 0; i < metrics.tabs.length; i++) {
        var d = Math.abs(x - metrics.tabs[i].cx);
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      return bestIdx;
    }

    function updatePointer(e) {
      var rect = hostEl.getBoundingClientRect();
      var lx = e.clientX - rect.left;
      var ly = e.clientY - rect.top;
      anim.pointerX = lx + bleedX;
      anim.pointerY = ly + bleedY;
      anim.pointerInside = true;
      anim.targetLightX = anim.pointerX - 45;
      anim.targetLightY = anim.pointerY - 85;
      anim.targetPull = sharedMotionQuery && sharedMotionQuery.matches ? 0 : pullMax;
      scheduleFrame();
    }

    hostEl.addEventListener('pointerenter', function (e) {
      if (e.pointerType === 'touch') return;
      updatePointer(e);
    }, { passive: true });
    hostEl.addEventListener('pointermove', function (e) {
      if (e.pointerType === 'touch' && !(anim.pointerDown && anim.canScrub)) return;
      updatePointer(e);
      if (anim.pointerDown && anim.canScrub && metrics.tabs.length) {
        var dx = Math.abs(e.clientX - anim.startClientX);
        if (!anim.scrubbing && dx > 10) {
          anim.scrubbing = true;
        }
        if (anim.scrubbing) {
          var rect = hostEl.getBoundingClientRect();
          var minCx = metrics.tabs[0].cx;
          var maxCx = metrics.tabs[metrics.tabs.length - 1].cx;
          anim.targetLensX = clamp(e.clientX - rect.left, minCx, maxCx);
          anim.scrubTargetIdx = tabIndexAtClientX(e.clientX);
        }
      }
    }, { passive: true });

    hostEl.addEventListener('pointerleave', function () {
      anim.pointerInside = false;
      anim.targetPull = 0;
      anim.targetLightX = bleedX + metrics.width * 0.24;
      anim.targetLightY = bleedY - metrics.height * 0.35;
      scheduleFrame();
    }, { passive: true });

    hostEl.addEventListener('pointerdown', function (e) {
      if (e.button !== undefined && e.button > 0) return;
      updatePointer(e);
      anim.pointerDown = true;
      anim.scrubbing = false;
      anim.scrubTargetIdx = -1;
      anim.canScrub = !!(scrubSelector && e.target && e.target.closest && e.target.closest(scrubSelector));
      anim.startClientX = e.clientX;
      anim.targetPress = 1.0;
      scheduleFrame();
    }, { passive: true });

    function finishPointer(e) {
      if (!anim.pointerDown) return;
      var wasScrubbing = anim.scrubbing;
      var scrubIdx = anim.scrubTargetIdx;
      anim.pointerDown = false;
      anim.scrubbing = false;
      anim.scrubTargetIdx = -1;
      anim.targetPress = anim.inputFocused ? 0.55 : 0.0;
      if (wasScrubbing && scrubIdx >= 0 && metrics.tabs[scrubIdx]) {
        metrics.tabs[scrubIdx].el.click();
        anim.targetLensX = metrics.tabs[scrubIdx].cx;
        anim.targetLensW = Math.max(36, metrics.tabs[scrubIdx].width - 2);
      } else if (e.type === 'pointercancel') {
        updateActiveTarget();
      }
      scheduleFrame();
    }

    window.addEventListener('pointerup', finishPointer, { passive: true });
    window.addEventListener('pointercancel', finishPointer, { passive: true });

    if (focusSelector) {
      var focusEl = hostEl.querySelector(focusSelector);
      if (focusEl) {
        focusEl.addEventListener('focus', function () {
          anim.inputFocused = true;
          if (!anim.pointerDown) anim.targetPress = 0.55;
          scheduleFrame();
        }, { passive: true });
        focusEl.addEventListener('blur', function () {
          anim.inputFocused = false;
          if (!anim.pointerDown) anim.targetPress = 0.0;
          scheduleFrame();
        }, { passive: true });
      }
    }

    function renderFrame(still) {
      var dropletHw = 0;
      var dropletHh = 0;
      var drawLensX = anim.lensX;
      var stretch = 0;
      if (lensSelector) {
        stretch = still ? 0 : clamp(Math.abs(anim.lensVx) * 0.00034, 0, 0.25);
        var pressBoost = 1 + anim.press * 0.035;
        var wallSquish = 0;
        if (metrics.tabs.length >= 2) {
          var minCenter = metrics.tabs[0].cx;
          var maxCenter = metrics.tabs[metrics.tabs.length - 1].cx;
          if (drawLensX < minCenter) wallSquish = clamp((minCenter - drawLensX) / 14, 0, 0.12);
          else if (drawLensX > maxCenter) wallSquish = clamp((drawLensX - maxCenter) / 14, 0, 0.12);
        }
        dropletHw = (anim.lensW * 0.5) * (1 + stretch - wallSquish) * pressBoost * 0.94;
        dropletHh = (anim.lensH * 0.5) * (1 - stretch * 0.44 + wallSquish * 0.65) * pressBoost * 0.94;
        if (metrics.width > dropletHw * 2 + 7) {
          drawLensX = clamp(drawLensX, dropletHw + 3.5, metrics.width - dropletHw - 3.5);
        }
        syncFallbackPill(drawLensX);
      }

      if (renderer) {
        renderer.draw({
          pillCx: bleedX + metrics.width * 0.5,
          pillCy: bleedY + metrics.height * 0.5,
          pillHw: metrics.width * 0.5,
          pillHh: metrics.height * 0.5,
          radius: metrics.radius,
          lensCx: bleedX + drawLensX,
          lensCy: bleedY + anim.lensY,
          lensHw: dropletHw,
          lensHh: dropletHh,
          lensRadius: Math.min(dropletHw, dropletHh),
          lensLift: 2.8 + anim.press * 1.4 + stretch * 1.6,
          pointerX: anim.pointerInside ? anim.pointerX : -9999,
          pointerY: anim.pointerInside ? anim.pointerY : -9999,
          pull: anim.pull,
          lightX: anim.lightX,
          lightY: anim.lightY,
          press: anim.press,
          dark: clamp(anim.dark, 0, 1)
        });
      }
    }

    function tick(now) {
      rafId = 0;
      if (sleeping || document.hidden) return;
      var rawMs = lastNow ? now - lastNow : 1000 / 60;
      var dt = clamp(rawMs / 1000, 0, 1 / 12);
      lastNow = now;

      var still = sharedMotionQuery && sharedMotionQuery.matches;
      if (!still && quality.sample(rawMs) && renderer) {
        renderer.resize(metrics.width + bleedX * 2, metrics.height + bleedY * 2);
      }
      if (still) {
        anim.lensX = anim.targetLensX;
        anim.lensW = anim.targetLensW;
        anim.pull = 0;
        anim.press = anim.targetPress;
        anim.lightX = anim.targetLightX;
        anim.lightY = anim.targetLightY;
        anim.dark = anim.targetDark;
        anim.lensVx = anim.lensVw = anim.pullV = anim.pressV = anim.lightVx = anim.lightVy = anim.darkV = 0;
      } else {
        if (lensSelector) {
          var r1 = stepSpring(anim.lensX, anim.lensVx, anim.targetLensX, dt, lensStiffness, lensDamping);
          anim.lensX = r1[0]; anim.lensVx = r1[1];
          var r2 = stepSpring(anim.lensW, anim.lensVw, anim.targetLensW, dt, 400, 21);
          anim.lensW = r2[0]; anim.lensVw = r2[1];
          if (metrics.tabs.length >= 2) {
            var minWall = metrics.tabs[0].cx - 5;
            var maxWall = metrics.tabs[metrics.tabs.length - 1].cx + 5;
            if (anim.lensX < minWall) {
              anim.lensX = minWall;
              if (anim.lensVx < 0) anim.lensVx *= -0.42;
            } else if (anim.lensX > maxWall) {
              anim.lensX = maxWall;
              if (anim.lensVx > 0) anim.lensVx *= -0.42;
            }
          }
        }
        var r3 = stepSpring(anim.pull, anim.pullV, anim.targetPull, dt, 260, 18);
        anim.pull = r3[0]; anim.pullV = r3[1];
        var r4 = stepSpring(anim.press, anim.pressV, anim.targetPress, dt, 420, 20);
        anim.press = r4[0]; anim.pressV = r4[1];
        var r5 = stepSpring(anim.lightX, anim.lightVx, anim.targetLightX, dt, 300, 24);
        anim.lightX = r5[0]; anim.lightVx = r5[1];
        var r6 = stepSpring(anim.lightY, anim.lightVy, anim.targetLightY, dt, 300, 24);
        anim.lightY = r6[0]; anim.lightVy = r6[1];
        var r7 = stepSpring(anim.dark, anim.darkV, anim.targetDark, dt, 320, 28);
        anim.dark = r7[0]; anim.darkV = r7[1];
      }

      renderFrame(still);

      var moving =
        (lensSelector && (
          Math.abs(anim.lensX - anim.targetLensX) > SINK_THRESH ||
          Math.abs(anim.lensVx) > 0.05 ||
          Math.abs(anim.lensW - anim.targetLensW) > SINK_THRESH ||
          Math.abs(anim.lensVw) > 0.05
        )) ||
        Math.abs(anim.pull - anim.targetPull) > SINK_THRESH ||
        Math.abs(anim.pullV) > 0.05 ||
        Math.abs(anim.press - anim.targetPress) > SINK_THRESH ||
        Math.abs(anim.pressV) > 0.05 ||
        Math.abs(anim.lightX - anim.targetLightX) > 0.05 ||
        Math.abs(anim.lightVx) > 0.1 ||
        Math.abs(anim.lightY - anim.targetLightY) > 0.05 ||
        Math.abs(anim.lightVy) > 0.1 ||
        Math.abs(anim.dark - anim.targetDark) > SINK_THRESH ||
        Math.abs(anim.darkV) > 0.05;

      if (moving && !still) {
        rafId = requestAnimationFrame(tick);
      }
    }

    function scheduleFrame() {
      if (!sleeping && !rafId && !document.hidden) {
        lastNow = performance.now();
        rafId = requestAnimationFrame(tick);
      }
    }

    function sleep() {
      sleeping = true;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    }

    function wake(snap) {
      sleeping = false;
      var nextDark = isDarkMode() ? 1 : 0;
      anim.targetDark = nextDark;
      if (snap === 'quiet' && anim.initialized) {
        if (Math.abs(anim.dark - nextDark) > 0.01) {
          anim.dark = nextDark;
          anim.darkV = 0;
          scheduleFrame();
        }
        return;
      }
      if (snap) {
        anim.dark = anim.targetDark;
        anim.darkV = 0;
      }
      measure(!!snap);
    }

    if (typeof ResizeObserver === 'function') {
      var ro = new ResizeObserver(function () {
        if (!sleeping) measure(false);
      });
      ro.observe(hostEl);
    } else {
      window.addEventListener('resize', function () {
        if (!sleeping) measure(false);
      });
    }

    if (typeof MutationObserver === 'function') {
      if (lensSelector) {
        var selfObserver = new MutationObserver(updateActiveTarget);
        selfObserver.observe(hostEl, { subtree: true, attributes: true, attributeFilter: ['class'] });
      }
      var bodyObserver = new MutationObserver(function () {
        anim.targetDark = isDarkMode() ? 1 : 0;
        scheduleFrame();
      });
      bodyObserver.observe(document.body, { attributes: true, attributeFilter: ['data-theme'] });
    }

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && !sleeping) scheduleFrame();
      else if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    });

    if (sharedMotionQuery && typeof sharedMotionQuery.addEventListener === 'function') {
      sharedMotionQuery.addEventListener('change', function () {
        if (!sleeping) scheduleFrame();
      });
    }

    var ctrl = { measure: measure, wake: wake, sleep: sleep };
    hostEl._sfLgCtrl = ctrl;
    return ctrl;
  }

  /* ------------------------------------------------------------
     Header Multi-Item Ray-Traced Liquid Glass Controller
     Renders 6 crisp 3D optical glass pills/circles without touching
     inner button/badge DOM (safe with .textContent writes).
     ------------------------------------------------------------ */
  function attachHeaderLiquidGlass(headerEl, itemDefs) {
    if (!headerEl || !itemDefs || !itemDefs.length) return null;
    if (headerEl.dataset.lgInit === '1' && headerEl._sfLgCtrl) {
      return headerEl._sfLgCtrl;
    }
    headerEl.dataset.lgInit = '1';

    var MAX_ITEMS = 6;
    var bleedY = 16;

    var refractHost = document.createElement('div');
    refractHost.className = 'sf-lg-hdr-refract-host';
    refractHost.setAttribute('aria-hidden', 'true');

    var canvas = document.createElement('canvas');
    canvas.className = 'sf-lg-hdr-canvas';
    canvas.setAttribute('aria-hidden', 'true');

    var items = [];
    for (var d = 0; d < itemDefs.length && items.length < MAX_ITEMS; d++) {
      var def = itemDefs[d];
      if (!def || !def.el) continue;
      var chip = document.createElement('div');
      chip.className = 'sf-lg-hdr-refract-chip';
      chip.style.setProperty('--sf-lg-filter', 'url(#sf-lg-filter-' + def.id + ')');
      if (def.tint && def.tint[3] > 0) {
        chip.dataset.lgTint = '1';
      }
      refractHost.appendChild(chip);
      items.push({
        id: def.id,
        filterId: 'sf-lg-filter-' + def.id,
        el: def.el,
        chip: chip,
        tint: def.tint || [0, 0, 0, 0],
        lastFilterKey: ''
      });
    }

    if (!items.length) return null;

    headerEl.insertBefore(canvas, headerEl.firstChild);
    headerEl.insertBefore(refractHost, canvas);
    headerEl.classList.add('sf-lg-header', 'sf-lg-ready');

    var quality = createGlassQualityBudget();
    var renderer = createHeaderGlassWebGL(canvas, quality.step);
    headerEl.dataset.lgWebgl = renderer ? '1' : '0';

    var useSvgRefract = sharedSvgSupported;
    headerEl.dataset.lgRefract = useSvgRefract ? 'svg' : 'css';

    canvas.addEventListener('webglcontextlost', function (e) {
      e.preventDefault();
      if (renderer) {
        renderer.destroy();
        renderer = null;
      }
      headerEl.dataset.lgWebgl = '0';
    });

    var rectsArr = new Float32Array(MAX_ITEMS * 4);
    var radiiArr = new Float32Array(MAX_ITEMS);
    var tintsArr = new Float32Array(MAX_ITEMS * 4);
    var pressArr = new Float32Array(MAX_ITEMS);
    var pressVArr = new Float32Array(MAX_ITEMS);
    var targetPressArr = new Float32Array(MAX_ITEMS);

    var hdrMetrics = {
      width: 360,
      height: 80,
      count: items.length
    };

    var anim = {
      pull: 0, pullV: 0, targetPull: 0,
      lightX: 160, lightVx: 0, targetLightX: 160,
      lightY: -100, lightVy: 0, targetLightY: -100,
      dark: isDarkMode() ? 1 : 0, darkV: 0, targetDark: isDarkMode() ? 1 : 0,
      pointerX: -9999,
      pointerY: -9999,
      pointerInside: false,
      pointerDown: false,
      hoverIdx: -1
    };

    var rafId = 0;
    var lastNow = 0;
    var sleeping = false;

    function renderFrame() {
      if (!renderer) return;
      renderer.draw({
        count: hdrMetrics.count,
        rects: rectsArr,
        radii: radiiArr,
        tints: tintsArr,
        press: pressArr,
        pointerX: anim.pointerInside ? anim.pointerX : -9999,
        pointerY: anim.pointerInside ? anim.pointerY : -9999,
        pull: anim.pull,
        lightX: anim.lightX,
        lightY: anim.lightY,
        dark: clamp(anim.dark, 0, 1)
      });
    }

    function measure(snap) {
      var hRect = headerEl.getBoundingClientRect();
      if (hRect.width < 20 || hRect.height < 20) return;

      hdrMetrics.width = hRect.width;
      hdrMetrics.height = hRect.height;

      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        var r = it.el.getBoundingClientRect();
        var cs = getComputedStyle(it.el);
        var visible = r.width >= 4 && r.height >= 4 && cs.display !== 'none' && cs.visibility !== 'hidden';
        var b4 = i * 4;

        if (!visible) {
          it.chip.style.display = 'none';
          rectsArr[b4] = -9999;
          rectsArr[b4 + 1] = -9999;
          rectsArr[b4 + 2] = 0;
          rectsArr[b4 + 3] = 0;
          radiiArr[i] = 0;
          tintsArr[b4] = tintsArr[b4 + 1] = tintsArr[b4 + 2] = tintsArr[b4 + 3] = 0;
          continue;
        }

        var relX = r.left - hRect.left;
        var relY = r.top - hRect.top;
        var rawRad = parseFloat(cs.borderTopLeftRadius);
        if (!isFinite(rawRad)) rawRad = r.height * 0.5;
        var rad = clamp(rawRad, 0, Math.min(r.width, r.height) * 0.5);

        it.chip.style.display = '';
        it.chip.style.left = relX.toFixed(2) + 'px';
        it.chip.style.top = relY.toFixed(2) + 'px';
        it.chip.style.width = r.width.toFixed(2) + 'px';
        it.chip.style.height = r.height.toFixed(2) + 'px';
        it.chip.style.borderRadius = rad.toFixed(2) + 'px';

        rectsArr[b4] = relX + r.width * 0.5;
        rectsArr[b4 + 1] = bleedY + relY + r.height * 0.5;
        rectsArr[b4 + 2] = r.width * 0.5;
        rectsArr[b4 + 3] = r.height * 0.5;
        radiiArr[i] = rad;

        tintsArr[b4] = it.tint[0];
        tintsArr[b4 + 1] = it.tint[1];
        tintsArr[b4 + 2] = it.tint[2];
        tintsArr[b4 + 3] = it.tint[3];

        if (useSvgRefract) {
          var fKey = Math.round(r.width) + 'x' + Math.round(r.height) + '@' + Math.round(rad);
          if (fKey !== it.lastFilterKey) {
            it.lastFilterKey = fKey;
            var dispScale = clamp(Math.round(r.height * 0.28), 6, 11);
            var ok = updateSvgDisplacementFilter(it.filterId, r.width, r.height, rad, dispScale);
            if (!ok) {
              useSvgRefract = false;
              headerEl.dataset.lgRefract = 'css';
            }
          }
        }
      }

      if (!anim.pointerInside) {
        anim.targetLightX = hRect.width * 0.34;
        anim.targetLightY = bleedY - 95;
        if (snap) {
          anim.lightX = anim.targetLightX;
          anim.lightY = anim.targetLightY;
        }
      }

      if (renderer) {
        renderer.resize(hdrMetrics.width, hdrMetrics.height + bleedY * 2);
      }

      if (snap) {
        anim.targetDark = isDarkMode() ? 1 : 0;
        anim.dark = anim.targetDark;
        anim.darkV = 0;
        lastNow = performance.now();
        renderFrame();
      } else {
        scheduleFrame();
      }
    }

    function itemIndexForEventTarget(target) {
      if (!target) return -1;
      for (var i = 0; i < items.length; i++) {
        if (target === items[i].el || (items[i].el.contains && items[i].el.contains(target))) {
          return i;
        }
      }
      return -1;
    }

    function syncItemTargets(activeIdx, down) {
      anim.hoverIdx = activeIdx;
      for (var i = 0; i < items.length; i++) {
        targetPressArr[i] = (i === activeIdx) ? (down ? 1.0 : 0.38) : 0.0;
      }
      anim.targetPull = (activeIdx >= 0 && !(sharedMotionQuery && sharedMotionQuery.matches)) ? 3.2 : 0.0;
    }

    function updateHeaderPointer(e, isDown) {
      var hRect = headerEl.getBoundingClientRect();
      anim.pointerX = e.clientX - hRect.left;
      anim.pointerY = (e.clientY - hRect.top) + bleedY;
      anim.pointerInside = true;
      anim.targetLightX = anim.pointerX - 42;
      anim.targetLightY = anim.pointerY - 82;
      var idx = itemIndexForEventTarget(e.target);
      syncItemTargets(idx, isDown);
      scheduleFrame();
    }

    headerEl.addEventListener('pointerenter', function (e) {
      if (e.pointerType === 'touch') return;
      updateHeaderPointer(e, anim.pointerDown);
    }, { passive: true });

    headerEl.addEventListener('pointermove', function (e) {
      if (e.pointerType === 'touch') return;
      updateHeaderPointer(e, anim.pointerDown);
    }, { passive: true });

    headerEl.addEventListener('pointerdown', function (e) {
      if (e.button !== undefined && e.button > 0) return;
      anim.pointerDown = true;
      updateHeaderPointer(e, true);
    }, { passive: true });

    headerEl.addEventListener('pointerleave', function () {
      anim.pointerInside = false;
      anim.pointerDown = false;
      syncItemTargets(-1, false);
      anim.targetLightX = hdrMetrics.width * 0.34;
      anim.targetLightY = bleedY - 95;
      scheduleFrame();
    }, { passive: true });

    function finishHeaderPointer() {
      if (!anim.pointerDown) return;
      anim.pointerDown = false;
      syncItemTargets(anim.pointerInside ? anim.hoverIdx : -1, false);
      scheduleFrame();
    }

    window.addEventListener('pointerup', finishHeaderPointer, { passive: true });
    window.addEventListener('pointercancel', finishHeaderPointer, { passive: true });

    function tick(now) {
      rafId = 0;
      if (sleeping || document.hidden) return;
      var rawMs = lastNow ? now - lastNow : 1000 / 60;
      var dt = clamp(rawMs / 1000, 0, 1 / 12);
      lastNow = now;

      var still = sharedMotionQuery && sharedMotionQuery.matches;
      var moving = false;
      if (!still && quality.sample(rawMs) && renderer) {
        renderer.resize(hdrMetrics.width, hdrMetrics.height + bleedY * 2);
      }

      if (still) {
        anim.pull = 0;
        anim.pullV = 0;
        anim.lightX = anim.targetLightX;
        anim.lightY = anim.targetLightY;
        anim.lightVx = anim.lightVy = 0;
        anim.dark = anim.targetDark;
        anim.darkV = 0;
        for (var s = 0; s < items.length; s++) {
          pressArr[s] = targetPressArr[s];
          pressVArr[s] = 0;
        }
      } else {
        var rp = stepSpring(anim.pull, anim.pullV, anim.targetPull, dt, 260, 18);
        anim.pull = rp[0]; anim.pullV = rp[1];
        var rlx = stepSpring(anim.lightX, anim.lightVx, anim.targetLightX, dt, 300, 24);
        anim.lightX = rlx[0]; anim.lightVx = rlx[1];
        var rly = stepSpring(anim.lightY, anim.lightVy, anim.targetLightY, dt, 300, 24);
        anim.lightY = rly[0]; anim.lightVy = rly[1];
        var rd = stepSpring(anim.dark, anim.darkV, anim.targetDark, dt, 320, 28);
        anim.dark = rd[0]; anim.darkV = rd[1];

        for (var i = 0; i < items.length; i++) {
          var rpr = stepSpring(pressArr[i], pressVArr[i], targetPressArr[i], dt, 420, 22);
          pressArr[i] = rpr[0];
          pressVArr[i] = rpr[1];
          if (Math.abs(pressArr[i] - targetPressArr[i]) > SINK_THRESH || Math.abs(pressVArr[i]) > 0.05) {
            moving = true;
          }
        }

        if (
          Math.abs(anim.pull - anim.targetPull) > SINK_THRESH || Math.abs(anim.pullV) > 0.05 ||
          Math.abs(anim.lightX - anim.targetLightX) > 0.05 || Math.abs(anim.lightVx) > 0.1 ||
          Math.abs(anim.lightY - anim.targetLightY) > 0.05 || Math.abs(anim.lightVy) > 0.1 ||
          Math.abs(anim.dark - anim.targetDark) > SINK_THRESH || Math.abs(anim.darkV) > 0.05
        ) {
          moving = true;
        }
      }

      renderFrame();

      if (moving && !still) {
        rafId = requestAnimationFrame(tick);
      }
    }

    function scheduleFrame() {
      if (!sleeping && !rafId && !document.hidden) {
        lastNow = performance.now();
        rafId = requestAnimationFrame(tick);
      }
    }

    function sleep() {
      sleeping = true;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    }

    function wake(snap) {
      sleeping = false;
      var nextDark = isDarkMode() ? 1 : 0;
      anim.targetDark = nextDark;
      if (snap === 'quiet' && anim.initialized) {
        if (Math.abs(anim.dark - nextDark) > 0.01) {
          anim.dark = nextDark;
          anim.darkV = 0;
          scheduleFrame();
        }
        return;
      }
      if (snap) {
        anim.dark = anim.targetDark;
        anim.darkV = 0;
      }
      measure(!!snap);
    }

    if (typeof ResizeObserver === 'function') {
      var ro = new ResizeObserver(function () {
        if (!sleeping) measure(false);
      });
      ro.observe(headerEl);
      for (var rIdx = 0; rIdx < items.length; rIdx++) {
        ro.observe(items[rIdx].el);
      }
    } else {
      window.addEventListener('resize', function () {
        if (!sleeping) measure(false);
      });
    }

    if (typeof MutationObserver === 'function') {
      var bodyObserver = new MutationObserver(function () {
        anim.targetDark = isDarkMode() ? 1 : 0;
        scheduleFrame();
      });
      bodyObserver.observe(document.body, { attributes: true, attributeFilter: ['data-theme'] });
    }

    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && !sleeping) scheduleFrame();
      else if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    });

    if (sharedMotionQuery && typeof sharedMotionQuery.addEventListener === 'function') {
      sharedMotionQuery.addEventListener('change', function () {
        if (!sleeping) scheduleFrame();
      });
    }

    var ctrl = { measure: measure, wake: wake, sleep: sleep };
    headerEl._sfLgCtrl = ctrl;
    return ctrl;
  }

  /* ------------------------------------------------------------
     Sticky Scroll-Reactive Topbar Liquid-Glass Strip
     Turns invisible at scrollY = 0 and condenses smoothly into a
     full-width OpenDesign-style chromatic glass taskbar on scroll.
     ------------------------------------------------------------ */
  function attachStickyTopBarGlass(topBarEl) {
    if (!topBarEl) return null;
    if (topBarEl.dataset.lgBarInit === '1' && topBarEl._sfLgBarCtrl) {
      return topBarEl._sfLgBarCtrl;
    }
    topBarEl.dataset.lgBarInit = '1';

    var barLayer = document.createElement('div');
    barLayer.className = 'sf-lg-topbar-bar';
    barLayer.setAttribute('aria-hidden', 'true');
    barLayer.style.setProperty('--sf-lg-filter', 'url(#sf-lg-filter-topbar)');
    topBarEl.insertBefore(barLayer, topBarEl.firstChild);

    var useSvgRefract = sharedSvgSupported;
    topBarEl.dataset.lgBarRefract = useSvgRefract ? 'svg' : 'css';
    var lastKey = '';

    function updateFilter() {
      var rect = topBarEl.getBoundingClientRect();
      if (rect.width < 20 || rect.height < 20) return;
      if (!useSvgRefract) return;
      var key = Math.round(rect.width) + 'x' + Math.round(rect.height);
      if (key === lastKey) return;
      lastKey = key;
      var ok = updateSvgDisplacementFilter('sf-lg-filter-topbar', rect.width, rect.height, 0, 12, { maxMapWidth: 256 });
      if (!ok) {
        useSvgRefract = false;
        topBarEl.dataset.lgBarRefract = 'css';
      }
    }

    function syncScroll() {
      var y = window.scrollY !== undefined ? window.scrollY : (document.documentElement ? document.documentElement.scrollTop : 0) || 0;
      var condensed = y > 10;
      if (topBarEl.classList.contains('is-condensed') !== condensed) {
        topBarEl.classList.toggle('is-condensed', condensed);
      }
    }

    window.addEventListener('scroll', syncScroll, { passive: true });
    if (typeof ResizeObserver === 'function') {
      var ro = new ResizeObserver(function () {
        updateFilter();
        syncScroll();
      });
      ro.observe(topBarEl);
    } else {
      window.addEventListener('resize', updateFilter, { passive: true });
    }

    updateFilter();
    syncScroll();

    var barCtrl = { measure: updateFilter, syncScroll: syncScroll };
    topBarEl._sfLgBarCtrl = barCtrl;
    return barCtrl;
  }

  /* ------------------------------------------------------------
     Bootstrap Main Surfaces & Lazy Ask AI Page Surfaces
     ------------------------------------------------------------ */
  var didInitSurfaces = false;

  function initAllLiquidGlassSurfaces() {
    if (didInitSurfaces) return;
    didInitSurfaces = true;

    var headerEl = document.querySelector('header.top-bar');
    var headerInner = headerEl ? (headerEl.querySelector('.top-bar-inner') || headerEl) : null;
    var nav = document.getElementById('bottomNav');
    var searchInner = document.querySelector('#aiSearchBar > .ai-search-inner');
    var aiPage = document.getElementById('aiPage');

    var topBarGlassCtrl = headerEl ? attachStickyTopBarGlass(headerEl) : null;

    var headerCtrl = headerInner ? attachHeaderLiquidGlass(headerInner, [
      { id: 'hdr-menu', el: headerInner.querySelector('.title-row .menu.inline .menu-button'), tint: [0, 0, 0, 0] },
      { id: 'hdr-theme', el: document.getElementById('themeToggle'), tint: [0, 0, 0, 0] },
      { id: 'hdr-cal', el: document.getElementById('calendarBtn'), tint: [0, 0, 0, 0] },
      { id: 'hdr-sprint', el: document.getElementById('newSprintBtn'), tint: [0.88, 0.27, 0.09, 0.84] }
    ]) : null;

    var navCtrl = nav ? attachLiquidGlassSurface(nav, {
      id: 'nav',
      bleedX: 12,
      bleedY: 18,
      maxDisp: 18,
      pullMax: 5.5,
      lensSelector: '.nav-tab.active',
      scrubSelector: '.nav-tab',
      lensStiffness: 420,
      lensDamping: 19.5
    }) : null;

    var searchCtrl = searchInner ? attachLiquidGlassSurface(searchInner, {
      id: 'search',
      bleedX: 10,
      bleedY: 14,
      maxDisp: 16,
      pullMax: 4.8
    }) : null;

    if (topBarGlassCtrl) {
      topBarGlassCtrl.measure();
      topBarGlassCtrl.syncScroll();
    }
    if (headerCtrl) headerCtrl.wake(true);
    if (navCtrl) navCtrl.wake(true);
    if (searchCtrl) searchCtrl.wake(true);

    function resnapMainSurfaces() {
      if (topBarGlassCtrl) {
        topBarGlassCtrl.measure();
        topBarGlassCtrl.syncScroll();
      }
      if (headerCtrl) headerCtrl.measure(true);
      if (navCtrl) navCtrl.measure(true);
      if (searchCtrl) searchCtrl.measure(true);
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', resnapMainSurfaces);
    }
    if (document.fonts) {
      if (document.fonts.ready) {
        document.fonts.ready.then(resnapMainSurfaces);
      }
      if (typeof document.fonts.addEventListener === 'function') {
        document.fonts.addEventListener('loadingdone', resnapMainSurfaces);
      }
    }
    window.addEventListener('load', resnapMainSurfaces, { once: true });

    if (!aiPage) return;

    var aiControllers = null;
    var aiBuilt = [false, false, false];
    var aiWarmTimer = 0;
    var aiInitFallbackTimer = 0;
    var lastChromeKey = '';
    var aiHeader = aiPage.querySelector('.ai-page-header');
    var aiModeBar = aiPage.querySelector('.ai-mode-bar');
    var aiSheetBar = document.getElementById('aiSheetBar');
    var aiSheetStatus = document.getElementById('aiSheetStatus');
    var aiPreviewTray = document.getElementById('aiImagePreviewTray');
    var aiInputBar = aiPage.querySelector('.ai-input-bar');

    function syncAiChromePadding() {
      if (!aiPage.classList.contains('open')) return;
      var pageRect = aiPage.getBoundingClientRect();
      if (pageRect.height < 40) return;

      var topEnd = 0;
      var topEls = [aiHeader, aiModeBar, aiSheetBar, aiSheetStatus];
      for (var i = 0; i < topEls.length; i++) {
        var tel = topEls[i];
        if (!tel || tel.offsetHeight <= 0) continue;
        if (getComputedStyle(tel).display === 'none') continue;
        topEnd = Math.max(topEnd, tel.getBoundingClientRect().bottom - pageRect.top);
      }

      var bottomStart = pageRect.height;
      var botEls = [aiPreviewTray, aiInputBar];
      for (var j = 0; j < botEls.length; j++) {
        var bel = botEls[j];
        if (!bel || bel.offsetHeight <= 0) continue;
        if (getComputedStyle(bel).display === 'none') continue;
        bottomStart = Math.min(bottomStart, bel.getBoundingClientRect().top - pageRect.top);
      }

      var topPad = Math.max(118, Math.round(topEnd + 14));
      var bottomPad = Math.max(88, Math.round((pageRect.height - bottomStart) + 14));
      var cKey = topPad + ':' + bottomPad;
      if (cKey === lastChromeKey) return;
      lastChromeKey = cKey;
      aiPage.style.setProperty('--ai-chrome-top', topPad + 'px');
      aiPage.style.setProperty('--ai-chrome-bottom', bottomPad + 'px');
    }

    function buildAiControllerAt(idx, startSleeping) {
      if (!aiControllers) aiControllers = [null, null, null];
      if (aiBuilt[idx]) return aiControllers[idx];
      aiBuilt[idx] = true;
      var ctrl = null;
      if (idx === 0 && aiHeader) {
        ctrl = attachLiquidGlassSurface(aiHeader, {
          id: 'ai-header',
          bleedX: 10,
          bleedY: 14,
          maxDisp: 16,
          pullMax: 4.8
        });
      } else if (idx === 1 && aiModeBar) {
        ctrl = attachLiquidGlassSurface(aiModeBar, {
          id: 'ai-mode',
          bleedX: 10,
          bleedY: 14,
          maxDisp: 16,
          pullMax: 4.8,
          lensSelector: '.ai-mode-btn.active',
          scrubSelector: '.ai-mode-btn',
          lensStiffness: 400,
          lensDamping: 22
        });
      } else if (idx === 2 && aiInputBar) {
        ctrl = attachLiquidGlassSurface(aiInputBar, {
          id: 'ai-input',
          bleedX: 10,
          bleedY: 14,
          maxDisp: 16,
          pullMax: 4.8,
          focusSelector: '#aiChatInput'
        });
      }
      aiControllers[idx] = ctrl;
      if (ctrl) {
        if (startSleeping) {
          ctrl.measure(true);
          ctrl.sleep();
        } else {
          ctrl.wake(true);
        }
      }
      return ctrl;
    }

    function ensureAllAiControllers(startSleeping) {
      for (var i = 0; i < 3; i++) {
        buildAiControllerAt(i, startSleeping);
      }
      return aiControllers;
    }

    function ensureAllAiControllersStaggered() {
      var idx = 0;
      function nextStep() {
        if (!aiPage.classList.contains('open')) return;
        while (idx < 3 && aiBuilt[idx]) idx++;
        if (idx >= 3) {
          syncAiChromePadding();
          return;
        }
        buildAiControllerAt(idx, false);
        idx++;
        if (idx < 3) {
          requestAnimationFrame(nextStep);
        } else {
          syncAiChromePadding();
        }
      }
      requestAnimationFrame(nextStep);
    }

    function allAiBuilt() {
      return aiBuilt[0] && aiBuilt[1] && aiBuilt[2];
    }

    function scheduleIdleWarmup() {
      var idx = 0;
      function stepWarm() {
        if (aiPage.classList.contains('open')) return;
        while (idx < 3 && aiBuilt[idx]) idx++;
        if (idx >= 3) return;
        buildAiControllerAt(idx, true);
        idx++;
        if (idx < 3) {
          if (typeof window.requestIdleCallback === 'function') {
            aiWarmTimer = window.requestIdleCallback(stepWarm, { timeout: 600 });
          } else {
            aiWarmTimer = setTimeout(stepWarm, 120);
          }
        }
      }
      function armWarmup() {
        setTimeout(function () {
          if (aiPage.classList.contains('open')) return;
          if (typeof window.requestIdleCallback === 'function') {
            aiWarmTimer = window.requestIdleCallback(stepWarm, { timeout: 1000 });
          } else {
            aiWarmTimer = setTimeout(stepWarm, 180);
          }
        }, isCoarseDevice ? 800 : 3500);
      }
      if (document.readyState === 'complete') armWarmup();
      else window.addEventListener('load', armWarmup, { once: true });
    }

    scheduleIdleWarmup();

    var wasAiOpen = aiPage.classList.contains('open');

    function setMainSurfacesSleeping(sleepNow) {
      var mainCtrls = [headerCtrl, navCtrl, searchCtrl];
      for (var i = 0; i < mainCtrls.length; i++) {
        if (!mainCtrls[i]) continue;
        if (sleepNow) mainCtrls[i].sleep();
        else if (mainCtrls[i] === headerCtrl) mainCtrls[i].wake(false);
        else mainCtrls[i].wake('quiet');
      }
    }

    function syncAiOpenState() {
      var open = aiPage.classList.contains('open');
      if (open === wasAiOpen && (open || !aiControllers)) return;
      wasAiOpen = open;
      if (aiInitFallbackTimer) {
        clearTimeout(aiInitFallbackTimer);
        aiInitFallbackTimer = 0;
      }
      if (open) {
        setMainSurfacesSleeping(true);
        if (allAiBuilt()) {
          // Pre-warmed: canvases already hold their frame; avoid forced reflow or WebGL draw during slide-up.
          for (var i = 0; i < aiControllers.length; i++) {
            if (aiControllers[i]) aiControllers[i].wake('quiet');
          }
          requestAnimationFrame(function () {
            if (!aiPage.classList.contains('open')) return;
            syncAiChromePadding();
          });
        } else {
          // First open before idle warmup finished: let CSS transform transition run unblocked, then build staggered 1 per frame after transition.
          aiInitFallbackTimer = setTimeout(function () {
            aiInitFallbackTimer = 0;
            if (!aiPage.classList.contains('open')) return;
            ensureAllAiControllersStaggered();
          }, 330);
        }
      } else {
        setMainSurfacesSleeping(false);
        if (aiControllers) {
          for (var j = 0; j < aiControllers.length; j++) {
            if (aiControllers[j]) aiControllers[j].sleep();
          }
        }
      }
    }

    if (typeof MutationObserver === 'function') {
      var pageObserver = new MutationObserver(function () {
        syncAiOpenState();
      });
      pageObserver.observe(aiPage, { attributes: true, attributeFilter: ['class'] });

      var chromeObserver = new MutationObserver(function () {
        if (!aiPage.classList.contains('open')) return;
        requestAnimationFrame(function () {
          syncAiChromePadding();
          if (aiControllers) {
            for (var i = 0; i < aiControllers.length; i++) {
              if (aiControllers[i]) aiControllers[i].measure(false);
            }
          }
        });
      });
      [aiSheetBar, aiSheetStatus, aiPreviewTray].forEach(function (el) {
        if (el) chromeObserver.observe(el, { attributes: true, attributeFilter: ['style', 'class'], childList: true });
      });
    }

    aiPage.addEventListener('transitionend', function (e) {
      if (e.target === aiPage && e.propertyName === 'transform' && aiPage.classList.contains('open')) {
        if (aiInitFallbackTimer) {
          clearTimeout(aiInitFallbackTimer);
          aiInitFallbackTimer = 0;
        }
        if (!allAiBuilt()) {
          ensureAllAiControllersStaggered();
        } else if (aiControllers) {
          for (var i = 0; i < aiControllers.length; i++) {
            if (aiControllers[i]) aiControllers[i].wake('quiet');
          }
        }
        syncAiChromePadding();
      }
    }, { passive: true });

    if (typeof ResizeObserver === 'function') {
      var pageRo = new ResizeObserver(function () {
        if (aiPage.classList.contains('open')) syncAiChromePadding();
      });
      pageRo.observe(aiPage);
    }

    if (aiPage.classList.contains('open')) {
      syncAiOpenState();
    }
  }

  if (document.getElementById('bottomNav') || document.getElementById('aiSearchBar')) {
    initAllLiquidGlassSurfaces();
  } else if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initAllLiquidGlassSurfaces);
  } else {
    initAllLiquidGlassSurfaces();
  }
})();
