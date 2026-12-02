// Session configs for the feature showcases: Annotations and DICOM
// (docs/annotations-demo.mdx, docs/dicom-demo.mdx), and the example prompts of
// the AI assistant page (docs/byok-chat-demo.mdx). Each page runs its session in the demo-instance
// deployment that ships exactly the plugins it shows
// (env/parts/demo/showcases.json).
// Plain JSON-serializable objects.

const SLIDE = 'Projects/demo/summer-school-coolab/slide.tiff';

// --- Annotations ------------------------------------------------------------
// The full `viewer` deployment ships the annotation plugin permanently. The
// session adds two annotation classes (a fresh viewer has none, and the panel
// would say "No class presets available") and a guided tutorial that starts
// on load. Nothing is saved: the demo instance has no persistence sink, so
// drawings live until the tab closes or get downloaded from Plugins →
// Annotations.
//
// Tutorial selectors are stable ids only (the tool buttons have generated ids,
// so the step points at the whole tool group). The annotations side panel ids
// carry the plugin id twice (`…-opendiv-gui_annotations-gui_annotations`).
export const annotationsConfig = {
  params: {
    bypassCache: true,
    notificationsPosition: 'top',
    // The global right dock (the "Slides" list) boots open in this deployment
    // and covers the viewer's own side tabs, Annotations included. The side
    // panels boot open whatever the reader's browser remembers, so the
    // tutorial can point into the Annotations panel without toggling it (the
    // tab is a toggle: a "click to open" step closes an already open panel).
    ui: {globalMenu: false, sideMenuTabs: true},
  },
  data: [SLIDE],
  background: [{dataReference: 0}],
  plugins: {
    gui_annotations: {
      staticPresets: [
        {presetID: 'tumor', color: '#e53935', factoryID: 'polygon', meta: {category: {name: 'Category', value: 'Tumor'}}},
        {presetID: 'stroma', color: '#1e88e5', factoryID: 'rect', meta: {category: {name: 'Category', value: 'Stroma'}}},
      ],
    },
    'extra-tutorials': {
      data: [
        {
          title: 'Annotations: draw, measure, export',
          attach: true,
          runDelay: 700,
          confirm: {
            title: 'Annotate the slide',
            message:
              'In under a minute we will show you how to outline a region, ' +
              'measure it and take the result with you as a file.',
            acceptLabel: 'Show me',
            declineLabel: 'Skip',
            illustrationIcon: 'ph-pen-nib',
          },
          content: [
            {
              'next #osd-0':
                'An H&amp;E whole-slide image. Pan with drag, zoom with the mouse wheel.',
            },
            {
              'next #gui_annotations-preset-swatch':
                'Pick an <b>annotation class</b> here — <i>Tumor</i> or <i>Stroma</i>. ' +
                'It sets the name and colour of what you draw; the left and right ' +
                'mouse buttons can each hold a different class.',
            },
            {
              'next #g-tools':
                'The <b>tools</b>. The one selected now navigates — dragging moves the ' +
                'slide. Below it: draw shapes, brush, eraser and the automatic selection wand.',
            },
            {
              'click [title*="create annotations manually"]':
                'Click the <b>draw tool</b> and pick a shape from its menu — ' +
                '<b>Rectangle</b> is the easiest to start with.',
            },
            {
              'next #osd-0':
                'Now <b>drag over the slide</b> to draw the shape. It becomes an annotation ' +
                'of the selected class, with its area on a label above it. Then press NEXT.',
            },
            {
              'next #osd-0':
                'Click the <b>speech bubble</b> on that label to add a note to the ' +
                'annotation — for example why you marked the region. The <b>Undo</b> ' +
                'button in the toolbar reverts the last change.',
            },
            {
              'next [id$="-right-menu-menu-opendiv-gui_annotations-gui_annotations"]':
                'The <b>Annotations</b> panel: your classes and every annotation you draw, ' +
                'grouped in layers.',
            },
            {
              'next [id$="-annotations-settings"]':
                '<b>Display settings</b> — turn on <i>Show measurements</i> to see each ' +
                'annotation\'s area or length on the slide.',
            },
            {
              'next #visual-menu-b-plugins':
                'Nothing is stored on this demo. To keep your work, open <b>Plugins → ' +
                'Annotations</b> and click <b>Download annotations</b> (GeoJSON, ASAP XML, ' +
                'QuPath…) before you close the tab.',
            },
          ],
        },
      ],
    },
  },
};

// --- DICOM (NCI Imaging Data Commons) -----------------------------------------
// Public DICOMweb, no credentials. A background references a study instead of
// a file; `derived: "auto"` also brings its segmentation and parametric map
// as overlays. Same study as env/parts/data/dicomweb-idc.json.
export const dicomConfig = {
  params: {
    bypassCache: true,
    notificationsPosition: 'top',
    // The parametric-map shader uploads half-float data.
    webGlPrecision: 'auto',
  },
  background: [
    {
      name: 'IDC slide with derived overlays',
      dataReference: {
        protocol: 'dicom',
        dataID: {
          studyUID: '2.25.80243218818500960592170645250812550533',
          expand: 'case',
          derived: 'auto',
        },
      },
    },
  ],
};

// --- AI assistant ------------------------------------------------------------

/** Example prompts for the AI assistant page, with the scripting namespace each one uses. */
export const scriptingPrompts = [
  {prompt: 'Zoom to 10× magnification and take a screenshot of what you see.', namespace: 'viewer'},
  {prompt: 'Set the prediction layer opacity to 30 %.', namespace: 'visualization'},
  {prompt: 'Draw a rectangle around the area I am looking at and name it "region of interest".', namespace: 'annotationsWrite'},
];
