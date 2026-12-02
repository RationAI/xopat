// Session configs for the Visualization showcases
// (docs/visualization-common-options.mdx, docs/visualization-shaders.mdx).
// Rendered one at a time by <DemoCards> (one card per example, one viewer).
//
// The pages run them in the demo instance's `visualization` deployment
// (shaders and layers only) on the public summer-school data, so keep every
// dataID inside devSetupSessions.js → AVAILABLE_DATA. Plain JSON-serializable objects.

const DATA = 'Projects/demo/summer-school-coolab/';
const SLIDE = DATA + 'slide.tiff';
const HEATMAP = DATA + 'heatmap_mask_precomputed.tiff';
const OCCLUSION = DATA + 'occlusion_mask_precomputed.tiff';
const GRADCAM = DATA + 'gradcam_mask.tiff';

/**
 * One background slide plus one visualization.
 * @param {string} name visualization name (shown in the Layers panel)
 * @param {(string|object)[]} overlays data entries after the slide (index 1…)
 * @param {object} shaders the visualization's shader map
 */
const session = (name, overlays, shaders) => ({
  params: {
    customBlending: true,
    // The point of these demos is the Layers panel: hide the navigator that
    // shares its column, and open the panels regardless of what the reader's
    // browser remembers from earlier demos.
    ui: {navigator: false, sideMenuTabs: true},
  },
  data: [SLIDE, ...overlays],
  background: [{dataReference: 0}],
  visualizations: [{name, shaders}],
});

// --- Common options -----------------------------------------------------------
// Options every shader understands, independent of its type.

export const commonOptions = [
  {
    key: 'opacity',
    title: 'Opacity',
    blurb:
      'Every layer has an opacity slider (0–1). The session sets the starting ' +
      'value with params.opacity; the reader can still drag it in the Layers panel.',
    config: session('Opacity', [HEATMAP], {
      prediction: {name: 'Model prediction', type: 'heatmap', dataReferences: [1], params: {opacity: 0.35}},
    }),
  },
  {
    key: 'locked',
    title: 'Locked controls',
    blurb:
      'A control set to interactive: false keeps its value but disappears from ' +
      'the UI — here the colour and the threshold are fixed, only opacity is left.',
    config: session('Locked controls', [HEATMAP], {
      prediction: {
        name: 'Model prediction (fixed colour and threshold)',
        type: 'heatmap',
        dataReferences: [1],
        params: {
          opacity: 0.7,
          color: {type: 'color', default: '#ff00ff', interactive: false},
          threshold: {type: 'range_input', default: 50, min: 1, max: 100, step: 1, interactive: false},
        },
      },
    }),
  },
  {
    key: 'control-type',
    title: 'Different control type',
    blurb:
      'A control can be swapped for another widget of the same value type: the ' +
      'heatmap threshold (in percent) is normally a slider with a number box ' +
      '(range_input); here it is a plain slider (range) starting at 30 %.',
    config: session('Control type', [HEATMAP], {
      prediction: {
        name: 'Model prediction',
        type: 'heatmap',
        dataReferences: [1],
        params: {
          opacity: 0.7,
          threshold: {type: 'range', default: 30, min: 1, max: 100, step: 1, title: 'Threshold (%)'},
        },
      },
    }),
  },
  {
    key: 'gamma',
    title: 'Gamma',
    blurb:
      'use_gamma applies a gamma curve to the data before the shader reads it ' +
      '(value^(1/gamma)). Values above 1 lift weak signal, values below 1 suppress it. ' +
      'Here gamma 3 makes the faint GradCam response visible — type 1 into the Gamma ' +
      'box in the Layers panel to see how little shows without it.',
    config: session('Gamma', [GRADCAM], {
      gradcam: {
        name: 'GradCam, gamma 3',
        type: 'heatmap',
        dataReferences: [1],
        params: {opacity: 0.9, use_gamma: 3, color: '#ff3c00'},
      },
    }),
  },
];

// --- Shader gallery -----------------------------------------------------------
// One shader per example, grouped by what the data are. Defaults wherever the
// shader has sensible ones, so the session shows the minimum needed.
//
// Left out until they render well on the demo data (checked 4. 11. 2026 against
// a local `npm run up -- showcases`): gridheatmap and iconmap paint the whole
// slide rectangle (no way to switch off the zero class without a validation
// warning), threshold / adaptive_threshold render blank, and every ac.tiff
// example (single_channel, channel-series, channel selection) shows the full
// rectangle in one colour — the same multi-channel problem as the Summer
// School activation clusters. Blend and clip modes were left out of the common
// options for the same reason (whole-rectangle colour, empty canvas).

const one = (key, title, group, blurb, overlays, shader) => ({
  key,
  title,
  group,
  blurb,
  config: session(title, overlays, {[key.replace(/-/g, '_')]: {name: title, ...shader}}),
});

export const shaderGallery = [
  // Model outputs: one scalar per pixel.
  one('heatmap', 'Heatmap', 'Model outputs',
    'Encodes the value in opacity of one colour — the default for a probability map.',
    [HEATMAP], {type: 'heatmap', dataReferences: [1], params: {opacity: 0.7}}),
  one('bipolar-heatmap', 'Bipolar heatmap', 'Model outputs',
    'Signed data: positive values in one colour, negative in another, transparent around zero.',
    [OCCLUSION], {type: 'bipolar-heatmap', dataReferences: [1], params: {colorHigh: '#00ff00', colorLow: '#ff0000'}}),
  one('colormap', 'Colormap', 'Model outputs',
    'Maps values to a colour ramp. The class breaks (draggable in the Layers panel) split it into ' +
    'classes that can be switched off; the palette has one more colour than there are breaks.',
    [GRADCAM], {type: 'colormap', dataReferences: [1], params: {opacity: 0.8, color: {type: 'colormap', default: 'Viridis', steps: 4, mode: 'sequential'}, threshold: {breaks: [0.25, 0.5, 0.75], mask: [0, 1, 1, 1]}}}),
  one('edge', 'Edge', 'Model outputs',
    'Draws only the boundary of the region above the threshold, so the tissue inside stays visible.',
    [HEATMAP], {type: 'edge', dataReferences: [1], params: {threshold: 50}}),

  // Over the tissue without hiding it.
  one('patternmap', 'Pattern map', 'Over the tissue',
    'A heatmap rendered as a sparse hatch pattern, so the slide underneath remains readable.',
    [HEATMAP], {type: 'patternmap', dataReferences: [1]}),

  // Image analysis directly on the H&E slide.
  one('sobel', 'Sobel', 'Image analysis',
    'Edge detector on the RGB slide.',
    [], {type: 'sobel', dataReferences: [0]}),
  one('stain-separation', 'Stain separation', 'Image analysis',
    'Colour deconvolution of H&E into its stains; pick the stain to show in the Layers panel.',
    [], {type: 'stain-separation', dataReferences: [0], params: {intensity: 4}}),


  // Helpers.
  one('grid', 'Grid', 'Helpers',
    'A measurement grid anchored to the slide — handy next to patch-level outputs.',
    [], {type: 'grid', dataReferences: [0], params: {color: '#000000', cell_x: 512, cell_y: 512}}),
];
