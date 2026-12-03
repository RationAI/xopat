/**
 * GLSL ES 3.00 programs.
 *
 * Every per-feature property the user can change interactively — preset colour,
 * layer visibility/opacity, selection, hover, hidden-while-editing, private
 * (dashed), an assigned style — is read from small textures indexed by the feature slot, never baked
 * into vertex buffers. Changing any of them is a texel upload, not a
 * re-tessellation; that is what keeps edits on a million-feature layer instant.
 */

const COMMON = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
precision highp sampler2D;

uniform usampler2D u_feat;
uniform sampler2D u_size;
uniform sampler2D u_preset;
uniform sampler2D u_layer;
uniform usampler2D u_feat2;
uniform sampler2D u_style;
uniform float u_time;
uniform float u_dpr;
uniform mat3 u_mat;
uniform vec2 u_res;
uniform float u_scale;
uniform float u_lod;
uniform int u_featW;
// Focal plane and split-slide region (see renderer.ts): -1 disables each test.
uniform usampler2D u_feat3;
uniform int u_z;
uniform float u_zGhost;
uniform int u_region;

const uint F_HIDDEN = 1u;
const uint F_SELECTED = 2u;
const uint F_HOVER = 4u;
const uint F_PRIVATE = 8u;
const uint F_FILTERED = 32u;
const uint F_POINT = 64u;
const uint X_HIGHLIGHT = 1u;
const uint Z_ALL = 65535u;

struct Feature {
    uint flags;
    uint extra;
    vec4 color;
    float layerVisible;
    float layerOpacity;
    float size;
    // Assigned style (styles.ts): negative opacity = inherit the global setting.
    float fillOpacity;
    float strokeOpacity;
    float strokeScale;
    float dashOn;
    float dashOff;
    float dashSpeed;
    // 1 on the current plane (or every plane), u_zGhost on another, 0 = not drawn.
    float planeAlpha;
    bool otherRegion;
};

Feature feature(uint slot) {
    uint w = uint(u_featW);
    ivec2 p = ivec2(int(slot % w), int(slot / w));
    uvec4 f = texelFetch(u_feat, p, 0);
    Feature o;
    o.flags = f.b;
    uint pi = f.r | (f.g << 8u);
    o.color = texelFetch(u_preset, ivec2(int(pi % 256u), int(pi / 256u)), 0);
    vec4 l = texelFetch(u_layer, ivec2(int(f.a), 0), 0);
    // The palette alpha is the class's own visibility/opacity; it rides on the layer's.
    o.layerVisible = o.color.a > 0.0 ? l.r : 0.0;
    o.layerOpacity = l.g * o.color.a;
    o.size = texelFetch(u_size, p, 0).r;
    uvec4 g = texelFetch(u_feat2, p, 0);
    o.extra = g.g;
    int si = int(g.r);
    vec4 s0 = texelFetch(u_style, ivec2(si, 0), 0);
    vec4 s1 = texelFetch(u_style, ivec2(si, 1), 0);
    vec4 s2 = texelFetch(u_style, ivec2(si, 2), 0);
    if (s0.a > 0.5) o.color.rgb = s0.rgb;
    o.fillOpacity = s1.r;
    o.strokeOpacity = s1.g;
    o.strokeScale = s1.b;
    o.dashOn = s1.a;
    o.dashOff = s2.r;
    o.dashSpeed = s2.g;
    uvec4 h = texelFetch(u_feat3, p, 0);
    o.planeAlpha = 1.0;
    if (u_z >= 0 && h.r != Z_ALL && (uint(u_z) < h.r || uint(u_z) > h.g)) o.planeAlpha = u_zGhost;
    o.otherRegion = u_region >= 0 && h.b != uint(u_region);
    o.layerOpacity *= o.planeAlpha;
    return o;
}

bool culled(Feature f) {
    return (f.flags & (F_HIDDEN | F_FILTERED)) != 0u || f.layerVisible < 0.5
        || f.planeAlpha <= 0.0 || f.otherRegion;
}

vec2 toPixel(vec2 p) {
    return (u_mat * vec3(p, 1.0)).xy;
}

vec4 toClip(vec2 px) {
    return vec4(px.x / u_res.x * 2.0 - 1.0, 1.0 - px.y / u_res.y * 2.0, 0.0, 1.0);
}

const vec4 OFFSCREEN = vec4(2.0, 2.0, 2.0, 1.0);
`;

export const FILL_VS = COMMON + `
in vec2 a_pos;
in uint a_slot;
uniform float u_fillOpacity;
out vec4 v_color;

void main() {
    Feature f = feature(a_slot);
    float base = f.fillOpacity >= 0.0 ? f.fillOpacity : u_fillOpacity;
    if (culled(f) || f.size * u_scale < u_lod || base <= 0.0) {
        gl_Position = OFFSCREEN;
        v_color = vec4(0.0);
        return;
    }
    float a = base * f.layerOpacity;
    if ((f.flags & F_SELECTED) != 0u) a = min(1.0, a + 0.2);
    else if ((f.flags & F_HOVER) != 0u) a = min(1.0, a + 0.1);
    if ((f.extra & X_HIGHLIGHT) != 0u) a = min(1.0, a + 0.15);
    v_color = vec4(f.color.rgb * a, a);
    gl_Position = toClip(toPixel(a_pos));
}
`;

export const FILL_FS = `#version 300 es
precision highp float;
in vec4 v_color;
out vec4 o_color;
void main() { o_color = v_color; }
`;

/** One instance per segment, expanded to a screen-space capsule (round joins/caps). */
export const STROKE_VS = COMMON + `
in vec4 a_seg;
in float a_dist;
in uint a_slot;
in float a_corner;
uniform float u_strokePx;
uniform float u_strokeOpacity;
uniform float u_dashPx;
out vec2 v_local;
flat out float v_len;
flat out float v_halfW;
flat out float v_dist;
flat out vec3 v_dash;
flat out vec4 v_color;

void main() {
    Feature f = feature(a_slot);
    float opacity = f.strokeOpacity >= 0.0 ? f.strokeOpacity : u_strokeOpacity;
    if (culled(f) || f.size * u_scale < u_lod || opacity <= 0.0) {
        gl_Position = OFFSCREEN;
        return;
    }
    vec2 p0 = toPixel(a_seg.xy);
    vec2 p1 = toPixel(a_seg.zw);
    vec2 d = p1 - p0;
    float len = length(d);
    vec2 dir = len > 1e-6 ? d / len : vec2(1.0, 0.0);
    vec2 n = vec2(-dir.y, dir.x);
    float w = u_strokePx * f.strokeScale;
    if ((f.flags & F_SELECTED) != 0u) w *= 2.0;
    else if ((f.flags & F_HOVER) != 0u) w *= 1.5;
    else if ((f.extra & X_HIGHLIGHT) != 0u) w *= 1.75;
    float hw = 0.5 * w;
    float ext = hw + 1.0;
    int vid = int(a_corner + 0.5);
    float along = vid < 2 ? -ext : len + ext;
    float side = (vid % 2) == 0 ? -ext : ext;
    v_local = vec2(along, side);
    v_len = len;
    v_halfW = hw;
    v_dist = a_dist * u_scale;
    // (on, off, shift) in device px; on == 0 means a solid line. A style's pattern
    // wins over the dashes that mark a private annotation.
    if (f.dashOn > 0.0) v_dash = vec3(f.dashOn * u_dpr, f.dashOff * u_dpr, u_time * f.dashSpeed * u_dpr);
    else if ((f.flags & F_PRIVATE) != 0u) v_dash = vec3(u_dashPx, u_dashPx * 0.75, 0.0);
    else v_dash = vec3(0.0);
    v_color = vec4(f.color.rgb, opacity * f.layerOpacity);
    gl_Position = toClip(p0 + dir * along + n * side);
}
`;

export const STROKE_FS = `#version 300 es
precision highp float;
in vec2 v_local;
flat in float v_len;
flat in float v_halfW;
flat in float v_dist;
flat in vec3 v_dash;
flat in vec4 v_color;
out vec4 o_color;

void main() {
    float dx = max(max(-v_local.x, v_local.x - v_len), 0.0);
    float dd = length(vec2(dx, v_local.y));
    float cov = clamp(v_halfW + 0.5 - dd, 0.0, 1.0);
    if (v_dash.x > 0.0) {
        float pos = v_dist + clamp(v_local.x, 0.0, v_len) - v_dash.z;
        if (mod(pos, v_dash.x + v_dash.y) > v_dash.x) discard;
    }
    if (cov <= 0.0) discard;
    float a = v_color.a * cov;
    o_color = vec4(v_color.rgb * a, a);
}
`;

/** One instance per feature: markers for points, level-of-detail dots for tiny shapes. */
export const DOT_VS = COMMON + `
in vec3 a_dot;
in uint a_slot;
in float a_corner;
uniform float u_dotPx;
uniform float u_pointPx;
uniform int u_forceDots;
// Density handling (density.ts): shapes smaller than u_cull are not drawn, and
// u_suppress withholds a crowded chunk's markers (1) or all its dots (2).
uniform float u_cull;
uniform int u_suppress;
out vec2 v_off;
flat out float v_r;
flat out float v_point;
flat out vec4 v_color;

void main() {
    Feature f = feature(a_slot);
    bool isPoint = (f.flags & F_POINT) != 0u;
    bool tiny = f.size * u_scale < u_lod;
    if (culled(f) || (!isPoint && !tiny && u_forceDots == 0)) {
        gl_Position = OFFSCREEN;
        return;
    }
    // What is selected, hovered or highlighted always draws. Mirrored by isWithheld() in density.ts.
    bool marked = (f.flags & (F_SELECTED | F_HOVER)) != 0u || (f.extra & X_HIGHLIGHT) != 0u;
    bool withheld = isPoint ? u_suppress >= 1 : (tiny && (u_suppress >= 2 || f.size * u_scale < u_cull));
    if (withheld && !marked) {
        gl_Position = OFFSCREEN;
        return;
    }
    float r = isPoint ? u_pointPx : u_dotPx;
    if ((f.flags & F_SELECTED) != 0u) r *= 1.6;
    else if ((f.flags & F_HOVER) != 0u) r *= 1.3;
    else if ((f.extra & X_HIGHLIGHT) != 0u) r *= 1.45;
    int vid = int(a_corner + 0.5);
    vec2 corner = vec2((vid % 2) == 0 ? -1.0 : 1.0, vid < 2 ? -1.0 : 1.0);
    v_off = corner * (r + 1.5);
    v_r = r;
    v_point = isPoint ? 1.0 : 0.0;
    v_color = vec4(f.color.rgb, f.layerOpacity);
    gl_Position = toClip(toPixel(a_dot.xy) + v_off);
}
`;

export const DOT_FS = `#version 300 es
precision highp float;
in vec2 v_off;
flat in float v_r;
flat in float v_point;
flat in vec4 v_color;
out vec4 o_color;

void main() {
    float d = length(v_off);
    float cov = clamp(v_r + 0.5 - d, 0.0, 1.0);
    if (cov <= 0.0) discard;
    vec3 rgb = v_color.rgb;
    // Points get a light rim so they read on any stain.
    if (v_point > 0.5 && d > v_r - 1.5) rgb = mix(rgb, vec3(1.0), 0.7);
    float a = v_color.a * cov;
    o_color = vec4(rgb * a, a);
}
`;

/** Attribute locations, bound before linking so every VAO agrees. */
export const ATTR = {
    POS: 0,
    SLOT: 1,
    SEG: 2,
    DIST: 3,
    DOT: 4,
    /** Per-vertex quad corner 0..3 (divisor 0), so instanced draws always have a non-instanced attribute. */
    CORNER: 5,
} as const;
