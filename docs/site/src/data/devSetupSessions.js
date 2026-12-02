// Data for the "Developer Setup" playground page
// (docs/dev-setup-playground.mdx): the data the demo server exposes, and the
// minimal session readers paste into the /dev_setup editor to start. The
// worked examples (layers, shaders, multi-channel, several visualizations)
// live on the Visualization showcase pages and the Summer School page, each
// with its "View session configuration" to copy from.
//
// IMPORTANT — data must exist on the demo server. The public demo deployment
// only serves the summer-school sample set under
// `Projects/demo/summer-school-coolab/`. A session referencing anything else
// will 404 on this deployment. When the demo data pool grows, add entries to
// AVAILABLE_DATA so the page lists them.
//
// Keep these plain JSON-serializable objects (no functions, no comments in the
// emitted JSON) — they are stringified verbatim into the URL and the docs.

const DATA = 'Projects/demo/summer-school-coolab/';
const id = (name) => DATA + name;

// The data files the public demo server exposes today. Surfaced in the docs so
// authors know what they can point a session at. `channels` notes multichannel.
export const AVAILABLE_DATA = [
  {dataID: id('slide.tiff'), role: 'H&E whole-slide image (use as background)'},
  {dataID: id('heatmap_mask_precomputed.tiff'), role: 'Single-channel model-prediction heatmap'},
  {dataID: id('heatmap_mask_unfinished.tiff'), role: 'Work-in-progress prediction heatmap'},
  {dataID: id('occlusion_mask_precomputed.tiff'), role: 'Signed occlusion-importance map (bipolar)'},
  {dataID: id('occlusion_mask_unfinished.tiff'), role: 'Work-in-progress occlusion map (bipolar)'},
  {dataID: id('gradcam_mask.tiff'), role: 'GradCam intensity map (drive through a colormap)'},
  {dataID: id('ac.tiff'), role: 'Multi-channel activation clusters (6 classes, one per channel)'},
];

// The smallest valid session: one data entry used as the background.
export const minimalConfig = {
  data: [id('slide.tiff')],
  background: [{dataReference: 0}],
};
