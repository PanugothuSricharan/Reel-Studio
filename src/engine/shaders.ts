// GLSL for the compositor. Written for Reel Studio (WebGL2).
// Pipeline per frame: each visible layer -> LAYER pass into its own texture (placement, chroma key,
// colour adjust) -> optional TRANSITION pass mixing two layers -> COMPOSITE pass blending onto
// the frame with a blend mode -> COPY to screen.

export const VERT = `#version 300 es
in vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }`;

export const LAYER_FRAG = `#version 300 es
precision highp float;
out vec4 outColor;
uniform sampler2D uSrc;
uniform vec2 uCanvas;    // render size in px
uniform vec2 uSrcSize;   // source size in px
uniform vec2 uCenter;    // layer centre in px, top-left origin
uniform vec2 uSize;      // layer size in px
uniform vec2 uRot;       // cos, sin
uniform vec2 uFlip;      // 1 = flip
uniform float uOpacity;
uniform float uTime;
// adjustments, all -1..1
uniform float uExposure, uBrightness, uContrast, uSaturation, uVibrance, uTemperature, uTint;
uniform float uHighlights, uShadows, uWhites, uBlacks, uFade, uSharpen, uVignette, uGrain;
// chroma key
uniform float uChromaOn, uChromaIntensity, uChromaShadow, uChromaSpill;
uniform vec3 uChromaColor;
// crop (fractions cut from l, t, r, b of the source), wipe (visible l, t, r, b of the layer), lens blur 0..1
uniform vec4 uCrop;
uniform vec4 uWipe;
uniform float uWipeOn;
uniform float uBlur;
uniform float uMip;      // 1 = the texture has mipmaps (needed for blur / fill)
// frame: 0 = rect, 1 = ellipse; radius / feather / border in render px; shadow 0..1
uniform float uShape, uRadius, uFeather, uShadow, uBorder, uMasked;
uniform vec3 uBorderColor;
// background fill: blurred cover-fit copy of the picture behind it
uniform float uBgFill;
uniform vec2 uFillSize;

// mask: 0 none, 1 linear, 2 mirror (strip), 3 circle, 4 rectangle, 5 heart, 6 star; centre and half size in px from the
// layer centre, cos / sin of its angle, soft edge and corner radius in px
uniform int uMaskType;
uniform vec4 uMaskBox;
uniform vec4 uMaskRot;   // cos, sin, feather px, corner px
uniform float uMaskInv;

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
vec2 chromaUV(vec3 c) { return vec2(-0.1146 * c.r - 0.3854 * c.g + 0.5 * c.b, 0.5 * c.r - 0.4542 * c.g - 0.0458 * c.b); }
float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
float sdBox(vec2 p, vec2 b, float r) { vec2 q = abs(p) - b + r; return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r; }
float shapeSD(vec2 p, vec2 h) {
  if (uShape > 0.5) return (length(p / h) - 1.0) * min(h.x, h.y);
  return sdBox(p, h, min(uRadius, min(h.x, h.y)));
}
float dot2(vec2 v) { return dot(v, v); }
float seg2(vec2 p, vec2 a, vec2 b) { vec2 e = b - a, w = p - a; return dot2(w - e * clamp(dot(w, e) / dot(e, e), 0.0, 1.0)); }
/** Signed distance to a closed outline given as points in a -1..1 box, measured in px (h = half size). */
float heartSD(vec2 p, vec2 h) {
  // the same outline the preview handles draw: six cubic curves, walked in short straight steps
  vec2 c[19] = vec2[19](vec2(0.0, 1.0), vec2(-0.35, 0.65), vec2(-1.0, 0.2), vec2(-1.0, -0.4), vec2(-1.0, -0.8), vec2(-0.72, -1.0), vec2(-0.48, -1.0),
    vec2(-0.25, -1.0), vec2(-0.08, -0.85), vec2(0.0, -0.65), vec2(0.08, -0.85), vec2(0.25, -1.0), vec2(0.48, -1.0), vec2(0.72, -1.0), vec2(1.0, -0.8), vec2(1.0, -0.4),
    vec2(1.0, 0.2), vec2(0.35, 0.65), vec2(0.0, 1.0));
  float d = 1e12, s = 1.0;
  vec2 a = c[0] * h;
  for (int i = 0; i < 6; i++) for (int k = 1; k <= 12; k++) {
    float t = float(k) / 12.0, u = 1.0 - t;
    vec2 b = (u * u * u * c[i * 3] + 3.0 * u * u * t * c[i * 3 + 1] + 3.0 * u * t * t * c[i * 3 + 2] + t * t * t * c[i * 3 + 3]) * h;
    d = min(d, seg2(p, a, b));
    if ((a.y > p.y) != (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) s = -s;
    a = b;
  }
  return s * sqrt(d);
}
float starSD(vec2 p, vec2 h) {
  float d = 1e12, s = 1.0;
  vec2 a = vec2(0.0, -1.0) * h;
  for (int i = 1; i <= 10; i++) {
    float r = i % 2 == 1 ? 0.45 : 1.0, t = float(i) * 0.6283185307 - 1.5707963268;
    vec2 b = vec2(cos(t), sin(t)) * r * h;
    d = min(d, seg2(p, a, b));
    if ((a.y > p.y) != (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) s = -s;
    a = b;
  }
  return s * sqrt(d);
}
/** How much of the picture the mask lets through at d (px from the layer centre, before flips). */
float maskAt(vec2 d) {
  vec2 q = d - uMaskBox.xy;
  q = vec2(q.x * uMaskRot.x + q.y * uMaskRot.y, -q.x * uMaskRot.y + q.y * uMaskRot.x);
  vec2 h = max(uMaskBox.zw, vec2(1.0));
  float s;
  if (uMaskType == 1) s = q.y;
  else if (uMaskType == 2) s = abs(q.y) - h.y;
  else if (uMaskType == 3) { float k = length(q / h); s = k < 1e-4 ? -min(h.x, h.y) : k * (k - 1.0) / length(q / (h * h)); } // ellipse, first-order distance
  else if (uMaskType == 4) s = sdBox(q, h, min(uMaskRot.w, min(h.x, h.y)));
  else if (uMaskType == 5) s = heartSD(q, h);
  else s = starSD(q, h);
  float f = max(uMaskRot.z, 0.75);
  float a = 1.0 - smoothstep(-f, f, s);
  return uMaskInv > 0.5 ? 1.0 - a : a;
}
vec2 cropUV(vec2 uv) { return vec2(mix(uCrop.x, 1.0 - uCrop.z, uv.x), mix(uCrop.y, 1.0 - uCrop.w, uv.y)); }
vec4 srcAt(vec2 suv, float blur) {
  if (blur <= 0.001 || uMip < 0.5) return texture(uSrc, suv);
  float lod = blur * 7.5;
  vec2 o = exp2(lod) * 0.75 / uSrcSize;
  return (textureLod(uSrc, suv, lod) * 2.0 + textureLod(uSrc, suv + vec2(o.x, o.y), lod) + textureLod(uSrc, suv + vec2(-o.x, o.y), lod)
        + textureLod(uSrc, suv + vec2(o.x, -o.y), lod) + textureLod(uSrc, suv - o, lod)) / 6.0;
}

vec3 grade(vec3 c, vec2 uv);

void main() {
  vec2 p = vec2(gl_FragCoord.x, uCanvas.y - gl_FragCoord.y);
  // blurred copy filling the whole canvas behind the picture (for a 16:9 clip on a 9:16 canvas)
  vec4 fill = vec4(0.0);
  if (uBgFill > 0.5 && uMip > 0.5) {
    vec2 fuv = clamp((p - uCanvas * 0.5) / uFillSize + 0.5, 0.0, 1.0);
    vec4 f = srcAt(cropUV(fuv), 0.75);
    vec3 fc = f.a > 0.0 ? f.rgb / f.a : vec3(0.0);
    fc = grade(fc, fuv) * 0.62;
    fill = vec4(fc, 1.0);
  }
  vec2 d = p - uCenter;
  d = vec2(d.x * uRot.x + d.y * uRot.y, -d.x * uRot.y + d.y * uRot.x); // rotate by -angle
  vec2 h = uSize * 0.5;
  vec2 uv = d / uSize + 0.5;
  float wipe = 1.0;
  if (uWipeOn > 0.5) {
    float e = 0.004;
    wipe = smoothstep(uWipe.x - e, uWipe.x + e, uv.x) * (1.0 - smoothstep(uWipe.z - e, uWipe.z + e, uv.x))
         * smoothstep(uWipe.y - e, uWipe.y + e, uv.y) * (1.0 - smoothstep(uWipe.w - e, uWipe.w + e, uv.y));
  }
  float sd = shapeSD(d, h);
  vec4 lay = vec4(0.0);
  bool inBox = uv.x >= 0.0 && uv.y >= 0.0 && uv.x <= 1.0 && uv.y <= 1.0;
  if (inBox && (uMasked < 0.5 || sd < 1.0)) {
    vec2 tuv = uv;
    if (uFlip.x > 0.5) tuv.x = 1.0 - tuv.x;
    if (uFlip.y > 0.5) tuv.y = 1.0 - tuv.y;
    vec2 suv = cropUV(tuv);
    vec4 src = srcAt(suv, uBlur);
    vec3 c = src.a > 0.0 ? src.rgb / src.a : src.rgb;
    float a = src.a;

    if (abs(uSharpen) > 0.001) {
      vec2 px = 1.0 / uSrcSize;
      vec3 blur = (texture(uSrc, suv + vec2(px.x, 0.0)).rgb + texture(uSrc, suv - vec2(px.x, 0.0)).rgb +
                   texture(uSrc, suv + vec2(0.0, px.y)).rgb + texture(uSrc, suv - vec2(0.0, px.y)).rgb) * 0.25;
      c += (c - blur) * uSharpen * 2.0;
    }

    if (uChromaOn > 0.5) {
      // distance in the colour (UV) plane, with brightness counted a little
      vec2 k = chromaUV(uChromaColor);
      vec2 q = chromaUV(c);
      float dist = length(q - k) + abs(luma(c) - luma(uChromaColor)) * (0.15 - 0.12 * uChromaShadow);
      float thr = mix(0.02, 0.32, uChromaIntensity);
      float keyA = smoothstep(thr, thr + 0.06 + 0.1 * uChromaIntensity, dist);
      a *= keyA;
      // spill: pull the key colour out of what remains
      vec3 kdir = normalize(uChromaColor - vec3(luma(uChromaColor)) + 1e-5);
      float spill = max(0.0, dot(c - vec3(luma(c)), kdir));
      c -= kdir * spill * uChromaSpill * (1.0 - keyA * 0.5);
    }
    c = grade(c, uv);
    if (uMasked > 0.5) {
      a *= uFeather > 0.5 ? 1.0 - smoothstep(-uFeather, 0.0, sd) : clamp(0.5 - sd, 0.0, 1.0);
      if (uBorder > 0.0) c = mix(c, uBorderColor, smoothstep(-uBorder - 0.75, -uBorder + 0.75, sd));
    }
    a *= wipe;
    if (uMaskType > 0) a *= maskAt(d);
    lay = vec4(c * a, a);
  }
  if (uShadow > 0.0) {
    float m = max(uSize.x, uSize.y);
    float br = m * 0.07;
    float ssd = shapeSD(d - vec2(0.0, m * 0.025), h);
    float sa = uShadow * 0.65 * (1.0 - smoothstep(-br * 0.6, br, ssd)) * (uWipeOn > 0.5 ? wipe : 1.0) * (uMaskType > 0 ? maskAt(d) : 1.0);
    lay += vec4(0.0, 0.0, 0.0, sa) * (1.0 - lay.a);
  }
  lay *= uOpacity;
  fill *= uOpacity;
  outColor = lay + fill * (1.0 - lay.a);
}

vec3 grade(vec3 c, vec2 uv) {
  c *= exp2(uExposure * 2.0);
  c += uBrightness * 0.22;
  c = (c - 0.5) * (uContrast >= 0.0 ? 1.0 + uContrast * 0.9 : 1.0 + uContrast * 0.6) + 0.5;
  float L = luma(c);
  c += uHighlights * 0.28 * smoothstep(0.45, 1.0, L);
  c += uShadows * 0.28 * (1.0 - smoothstep(0.0, 0.55, L));
  c += uWhites * 0.18 * smoothstep(0.7, 1.0, L);
  c += uBlacks * 0.18 * (1.0 - smoothstep(0.0, 0.3, L));
  c.r += uTemperature * 0.09; c.b -= uTemperature * 0.09;
  c.g -= uTint * 0.07;
  L = luma(c);
  c = mix(vec3(L), c, 1.0 + uSaturation);
  float sat = max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));
  c = mix(vec3(L), c, 1.0 + uVibrance * (1.0 - clamp(sat, 0.0, 1.0)));
  if (uFade > 0.0) c = c * (1.0 - uFade * 0.28) + uFade * 0.12; else c = mix(c, smoothstep(0.0, 1.0, c), -uFade);
  float vd = distance(uv, vec2(0.5));
  float vig = smoothstep(0.32, 0.85, vd);
  c = uVignette >= 0.0 ? c * (1.0 - uVignette * vig) : mix(c, vec3(1.0), -uVignette * vig);
  if (uGrain > 0.0) c += (hash(uv * uSrcSize + fract(uTime) * 91.7) - 0.5) * uGrain * 0.22;
  return clamp(c, 0.0, 1.0);
}`;

export const COMPOSITE_FRAG = `#version 300 es
precision highp float;
out vec4 outColor;
uniform sampler2D uDst;
uniform sampler2D uLayer;
uniform vec2 uCanvas;
uniform int uMode;

vec3 overlayF(vec3 b, vec3 s) { return mix(2.0 * b * s, 1.0 - 2.0 * (1.0 - b) * (1.0 - s), step(0.5, b)); }
vec3 softLight(vec3 b, vec3 s) {
  vec3 d = mix(sqrt(b), ((16.0 * b - 12.0) * b + 4.0) * b, step(b, vec3(0.25)));
  return mix(b - (1.0 - 2.0 * s) * b * (1.0 - b), b + (2.0 * s - 1.0) * (d - b), step(0.5, s));
}

void main() {
  vec2 uv = gl_FragCoord.xy / uCanvas;
  vec4 dst = texture(uDst, uv);
  vec4 lay = texture(uLayer, uv);
  if (lay.a <= 0.0) { outColor = dst; return; }
  vec3 s = lay.rgb / lay.a;
  vec3 b = dst.a > 0.0 ? dst.rgb / dst.a : vec3(0.0);
  vec3 r = s;
  if (uMode == 1) r = b * s;
  else if (uMode == 2) r = 1.0 - (1.0 - b) * (1.0 - s);
  else if (uMode == 3) r = overlayF(b, s);
  else if (uMode == 4) r = min(b, s);
  else if (uMode == 5) r = max(b, s);
  else if (uMode == 6) r = min(vec3(1.0), b / max(1.0 - s, 1e-4));
  else if (uMode == 7) r = 1.0 - min(vec3(1.0), (1.0 - b) / max(s, 1e-4));
  else if (uMode == 8) r = softLight(b, s);
  else if (uMode == 9) r = overlayF(s, b);
  else if (uMode == 10) r = abs(b - s);
  else if (uMode == 11) r = min(vec3(1.0), b + s);
  vec3 col = mix(b, r, lay.a);
  float a = lay.a + dst.a * (1.0 - lay.a);
  outColor = vec4(col * a, a);
}`;

export const TRANSITION_FRAG = `#version 300 es
precision highp float;
out vec4 outColor;
uniform sampler2D uA; // outgoing clip
uniform sampler2D uB; // incoming clip
uniform vec2 uCanvas;
uniform float uP;
uniform int uType;
uniform vec3 uColor;

vec4 at(sampler2D t, vec2 uv) { return (uv.x < 0.0 || uv.y < 0.0 || uv.x > 1.0 || uv.y > 1.0) ? vec4(0.0) : texture(t, uv); }
vec4 blurAt(sampler2D t, vec2 uv, float r) {
  vec4 s = vec4(0.0);
  for (int i = -3; i <= 3; i++) for (int j = -3; j <= 3; j++) s += at(t, uv + vec2(float(i), float(j)) * r / 3.0);
  return s / 49.0;
}
float lum(vec4 c) { return dot(c.rgb, vec3(0.2126, 0.7152, 0.0722)); }
vec4 inv(vec4 c) { return vec4(c.a - c.rgb, c.a); } // premultiplied negative
float rnd(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
// push: A moves out along dir, B follows it in
vec4 pushAt(vec2 uv, vec2 dir, float e) {
  vec2 q = uv + dir * e;
  return (q.x >= 0.0 && q.y >= 0.0 && q.x <= 1.0 && q.y <= 1.0) ? at(uA, q) : at(uB, q - dir);
}
vec4 whip(vec2 uv, vec2 dir, float p) {
  float e = p < 0.5 ? 4.0 * p * p * p : 1.0 - pow(-2.0 * p + 2.0, 3.0) / 2.0;
  float amt = sin(p * 3.14159) * 0.22;
  vec4 s = vec4(0.0);
  for (int i = 0; i < 16; i++) s += pushAt(uv + dir * amt * (float(i) / 15.0 - 0.5), dir, e);
  return s / 16.0;
}
vec4 zoomBlur(sampler2D t, vec2 uv, float zoom, float amt) {
  vec4 s = vec4(0.0);
  vec2 c = vec2(0.5);
  for (int i = 0; i < 14; i++) { float k = 1.0 - amt * float(i) / 13.0; s += at(t, (uv - c) / (zoom * (1.0 + (1.0 - k))) + c); }
  return s / 14.0;
}

void main() {
  vec2 uv = gl_FragCoord.xy / uCanvas; // bottom-left origin
  float p = clamp(uP, 0.0, 1.0);
  float e = p < 0.5 ? 4.0 * p * p * p : 1.0 - pow(-2.0 * p + 2.0, 3.0) / 2.0;
  vec4 A = at(uA, uv), B = at(uB, uv);
  vec4 r = mix(A, B, p);
  if (uType == 2) r = p < 0.5 ? mix(A, vec4(0, 0, 0, 1), p * 2.0) : mix(vec4(0, 0, 0, 1), B, p * 2.0 - 1.0);
  else if (uType == 3) r = p < 0.5 ? mix(A, vec4(1), p * 2.0) : mix(vec4(1), B, p * 2.0 - 1.0);
  else if (uType == 4) { r = uv.x > 1.0 - e ? at(uB, uv - vec2(1.0 - e, 0.0)) : at(uA, uv + vec2(e, 0.0)); }
  else if (uType == 5) { r = uv.x < e ? at(uB, uv + vec2(1.0 - e, 0.0)) : at(uA, uv - vec2(e, 0.0)); }
  else if (uType == 6) { r = uv.y < e ? at(uB, uv + vec2(0.0, 1.0 - e)) : at(uA, uv - vec2(0.0, e)); }
  else if (uType == 7) { r = uv.y > 1.0 - e ? at(uB, uv - vec2(0.0, 1.0 - e)) : at(uA, uv + vec2(0.0, e)); }
  else if (uType == 8) r = mix(A, B, smoothstep(1.0 - p - 0.04, 1.0 - p + 0.04, uv.x) * step(0.0001, p));
  else if (uType == 9) r = mix(A, B, 1.0 - smoothstep(p - 0.04, p + 0.04, uv.x));
  else if (uType == 10) r = mix(at(uA, (uv - 0.5) / (1.0 + e * 0.6) + 0.5), at(uB, (uv - 0.5) / (0.7 + 0.3 * e) + 0.5), e);
  else if (uType == 11) r = mix(at(uA, (uv - 0.5) * (1.0 + e * 0.4) + 0.5), at(uB, (uv - 0.5) * (1.3 - 0.3 * e) + 0.5), e);
  else if (uType == 12) {
    vec2 d = (uv - 0.5) * vec2(uCanvas.x / uCanvas.y, 1.0);
    float rad = e * 0.85;
    r = mix(A, B, 1.0 - smoothstep(rad - 0.02, rad + 0.02, length(d)));
  }
  else if (uType == 13) { float br = sin(p * 3.14159) * 0.03; r = mix(blurAt(uA, uv, br), blurAt(uB, uv, br), p); }
  else if (uType == 14) r = p < 0.5 ? inv(A) : mix(inv(B), B, smoothstep(0.7, 1.0, p));            // negative flash
  else if (uType == 15) {                                                                              // colour flash with a ghost of the picture
    vec4 fa = vec4(uColor * (0.78 + 0.3 * lum(A)), 1.0), fb = vec4(uColor * (0.78 + 0.3 * lum(B)), 1.0);
    r = p < 0.5 ? mix(A, fa, smoothstep(0.0, 0.25, p)) : mix(fb, B, smoothstep(0.75, 1.0, p));
  }
  else if (uType == 16) r = whip(uv, vec2(1.0, 0.0), p);   // whip left (content moves left)
  else if (uType == 17) r = whip(uv, vec2(-1.0, 0.0), p);
  else if (uType == 18) r = whip(uv, vec2(0.0, -1.0), p);  // whip up (bottom-left origin)
  else if (uType == 19) r = whip(uv, vec2(0.0, 1.0), p);
  else if (uType == 20) {                                                                              // punch through: zoom blur
    float q = p < 0.5 ? p * 2.0 : (1.0 - p) * 2.0;
    float amt = q * q * 0.35;
    r = p < 0.5 ? zoomBlur(uA, uv, 1.0 + q * q * 0.6, amt) : zoomBlur(uB, uv, 1.0 + q * q * 0.6, amt);
  }
  else if (uType == 21) {                                                                              // glitch: RGB split and torn rows
    float q = sin(p * 3.14159);
    float row = floor(uv.y * 24.0);
    float tear = (rnd(vec2(row, floor(p * 12.0))) - 0.5) * 0.12 * q * step(0.55, rnd(vec2(row * 1.7, floor(p * 9.0))));
    vec2 o = vec2(0.025 * q, 0.0);
    vec2 u2 = uv + vec2(tear, 0.0);
    vec4 X0 = p < 0.5 ? at(uA, u2 - o) : at(uB, u2 - o), X1 = p < 0.5 ? at(uA, u2) : at(uB, u2), X2 = p < 0.5 ? at(uA, u2 + o) : at(uB, u2 + o);
    r = vec4(X0.r, X1.g, X2.b, X1.a);
  }
  else if (uType == 22) r = mix(A, B, 1.0 - smoothstep(e - 0.04, e + 0.04, uv.y));       // wipe up
  else if (uType == 23) r = mix(A, B, smoothstep(1.0 - e - 0.04, 1.0 - e + 0.04, uv.y));  // wipe down
  else if (uType == 24) {                                                                              // rounded box grows from the centre
    vec2 asp = vec2(uCanvas.x / uCanvas.y, 1.0);
    vec2 d = abs(uv - 0.5) * asp;
    vec2 hb = vec2(0.5) * asp * e * 1.05;
    float rr = 0.06 * (1.0 - e);
    vec2 q = d - hb + rr;
    float sd = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - rr;
    r = mix(B, at(uA, (uv - 0.5) / (1.0 + e * 0.08) + 0.5), smoothstep(-0.004, 0.004, sd));
  }
  else if (uType == 25) { float t = p * 1.3 - 0.15; r = mix(A, B, 1.0 - smoothstep(t - 0.15, t + 0.15, lum(B))); } // dark parts of B first
  outColor = r;
}`;

export const COPY_FRAG = `#version 300 es
precision highp float;
out vec4 outColor;
uniform sampler2D uTex;
uniform vec2 uCanvas;
uniform vec3 uBg;
void main() {
  vec4 c = texture(uTex, gl_FragCoord.xy / uCanvas);
  outColor = vec4(c.rgb + uBg * (1.0 - c.a), 1.0);
}`;

export const TRANSITION_IDS: Record<string, number> = {
  dissolve: 1, fadeBlack: 2, fadeWhite: 3, slideLeft: 4, slideRight: 5, slideUp: 6, slideDown: 7,
  wipeLeft: 8, wipeRight: 9, zoomIn: 10, zoomOut: 11, circle: 12, blur: 13,
  invert: 14, colorFlash: 15, whipLeft: 16, whipRight: 17, whipUp: 18, whipDown: 19, zoomBlur: 20, glitch: 21,
  wipeUp: 22, wipeDown: 23, boxReveal: 24, lumaFade: 25,
};

// Export only: a decoded YUV 4:2:0 frame (BT.709, limited range; three R8 planes) -> RGBA texture.
export const YUV2RGB_FRAG = `#version 300 es
precision highp float;
out vec4 outColor;
uniform sampler2D uY, uU, uV;
uniform vec2 uSize;
void main() {
  vec2 uv = gl_FragCoord.xy / uSize;
  float y = (texture(uY, uv).r * 255.0 - 16.0) / 219.0;
  float u = (texture(uU, uv).r * 255.0 - 128.0) / 224.0;
  float v = (texture(uV, uv).r * 255.0 - 128.0) / 224.0;
  vec3 rgb = vec3(y + 1.5748 * v, y - 0.1873 * u - 0.4681 * v, y + 1.8556 * u);
  outColor = vec4(clamp(rgb, 0.0, 1.0), 1.0);
}`;

// Export only: the finished frame (over the background colour) -> yuv420p bytes (BT.709, limited range),
// packed 4 bytes a texel in FFmpeg's planar order, top row first, so readPixels gives FFmpeg its exact input.
// Chroma is the 2x2 average, taken with one linear sample at the corner the four pixels share.
export const PACK_YUV_FRAG = `#version 300 es
precision highp float;
precision highp int;
out vec4 outColor;
uniform sampler2D uTex;
uniform vec3 uBg;
uniform int uW, uH, uTW;
vec3 rgbAt(vec2 px) {
  vec4 c = texture(uTex, px / vec2(float(uW), float(uH)));
  return c.rgb + uBg * (1.0 - c.a);
}
float byteAt(int i) {
  int wh = uW * uH;
  if (i < wh) {
    int x = i % uW, y = i / uW;
    vec3 c = rgbAt(vec2(float(x) + 0.5, float(uH - y) - 0.5));
    return (16.0 + 219.0 * dot(c, vec3(0.2126, 0.7152, 0.0722))) / 255.0;
  }
  int cw = uW / 2, ch = uH / 2, j = i - wh;
  bool isV = j >= cw * ch;
  if (isV) j -= cw * ch;
  if (j >= cw * ch) return 0.0;
  int x = j % cw, y = j / cw;
  vec3 c = rgbAt(vec2(float(2 * x + 1), float(uH - 2 * y - 1)));
  float yl = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float d = isV ? (c.r - yl) / 1.5748 : (c.b - yl) / 1.8556;
  return (128.0 + 224.0 * d) / 255.0;
}
void main() {
  int base = (int(gl_FragCoord.y) * uTW + int(gl_FragCoord.x)) * 4;
  outColor = vec4(byteAt(base), byteAt(base + 1), byteAt(base + 2), byteAt(base + 3));
}`;

/** Export: a decoded video frame turned upright (uRot = degrees clockwise) and optionally box-filtered when shrinking. */
export const ROTATE_FRAG = `#version 300 es
precision highp float;
out vec4 outColor;
uniform sampler2D uTex;
uniform vec2 uSize;
uniform int uRot;
uniform int uTaps;
vec2 src(vec2 p) {
  if (uRot == 90) return vec2(p.y, 1.0 - p.x);
  if (uRot == 180) return vec2(1.0 - p.x, 1.0 - p.y);
  if (uRot == 270) return vec2(1.0 - p.y, p.x);
  return p;
}
void main() {
  vec2 p = gl_FragCoord.xy / uSize;
  vec4 c;
  if (uTaps == 1) {
    vec2 d = 0.25 / uSize;
    c = 0.25 * (texture(uTex, src(p + vec2(-d.x, -d.y))) + texture(uTex, src(p + vec2(d.x, -d.y)))
              + texture(uTex, src(p + vec2(-d.x, d.y))) + texture(uTex, src(p + vec2(d.x, d.y))));
  } else c = texture(uTex, src(p));
  outColor = vec4(c.rgb, 1.0);
}`;
