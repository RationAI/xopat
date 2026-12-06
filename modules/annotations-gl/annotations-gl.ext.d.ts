/**
 * Ambient types of the annotation engine, for elements that may not import
 * across boundaries (plugins, other modules):
 *
 *     /// <reference path="../../modules/annotations-gl/annotations-gl.ext.d.ts" />
 *     const gl = singletonModule("annotations-gl") as AnnotationsGL.Module;
 *
 * This file only aliases the contract in `src/api.ts`. The engine's classes
 * declare `implements` against that contract, so these types cannot drift
 * from the code — add or change a member there, never here.
 */
declare namespace AnnotationsGL {
    // ---------------------------------------------------------------- entry points
    /** The engine module: `singletonModule("annotations-gl")`. */
    type Module = import("./src/api").AnnotationsEngine;
    /** `engine.constructor`: base tool classes, helpers, the fabric model bridge. */
    type ModuleStatics = import("./src/api").AnnotationsEngineStatics;
    /** One viewer's annotations: `engine.layerFor(viewer)`. */
    type Layer = import("./src/api").AnnotationLayer;
    type SimilarityCriterion = import("./src/api").SimilarityCriterion;

    // ---------------------------------------------------------------- data
    type AnnotationRecord = import("./src/api").AnnotationRecord;
    type AnnotationComment = import("./src/api").AnnotationComment;
    type CommentAuthor = import("./src/api").CommentAuthor;
    type Model = import("./src/api").GLAnnotationModel;
    type Bounds = import("./src/api").Bounds;
    type Point = import("./src/api").Point;
    type LockState = import("./src/api").LockState;
    type ChangeOrigin = import("./src/api").ChangeOrigin;
    type ChangeSource = import("./src/api").ChangeSource;
    type MutationOptions = import("./src/api").MutationOptions;
    /** Statistics of one region of interest (`layer.roiStats`). */
    type RoiStats = import("./src/api").RoiStatsCalibrated;

    // ---------------------------------------------------------------- classes and layers
    type Preset = import("./src/api").Preset;
    type PresetRecord = import("./src/api").PresetRecord;
    type PresetRegistry = import("./src/api").AnnotationClasses;
    type LayerInfo = import("./src/api").LayerInfo;
    type LayerRegistry = import("./src/api").AnnotationLayerList;

    // ---------------------------------------------------------------- listing and filters
    type AnnotationRow = import("./src/api").AnnotationRow;
    type FindFilter = import("./src/api").AnnotationFilter;
    type FilterSpec = import("./src/api").AnnotationFilterSpec;
    type FilterType = import("./src/api").FilterType;
    type FilterValue = import("./src/api").FilterValue;
    type FilterValues = import("./src/api").FilterValues;
    type Settings = import("./src/api").LayerSettings;

    // ---------------------------------------------------------------- extension
    type ShapeKind = import("./src/api").ShapeKind;
    type RegisteredKind = import("./src/api").RegisteredKind;
    type ToolHost = import("./src/api").ToolHost;
    type Tool = import("./src/api").Tool;
    type ToolDescriptor = import("./src/api").ToolDescriptor;
    type RegisteredTool = import("./src/api").RegisteredTool;
    type CreateOptions = import("./src/api").CreateOptions;
    type ScreenView = import("./src/api").ScreenView;
    type StyleSpec = import("./src/api").StyleSpec;
    type PropType = import("./src/api").PropType;
    type Guard = import("./src/api").Guard;
    type GuardChange = import("./src/api").GuardChange;
    type LockPolicy = import("./src/api").LockPolicy;
    type LabelProvider = import("./src/api").LabelProvider;
    type PillSlot = import("./src/api").PillSlot;
    type NativeFormat = import("./src/api").NativeFormat;
    type Mask = import("./src/api").Mask;
    type VocabularyEntry = import("./src/api").VocabularyEntry;
    type VocabularySpec = import("./src/api").VocabularySpec;
}
