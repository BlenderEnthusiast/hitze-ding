# Device-specific campus landscapes

Copy the website update into your existing Stratum project folder. Install the ZIP under `tools/blender/` through Blender’s **Install from Disk**. Open your own campus scene and set **Export folder** to the extracted folder containing `index.html`. Mark the terrain and paths **Keep geometry** and tree or bush collections **Adaptive detail**. Click **Export + Bake Lighting**. A landscape-only assignment adds scenery to the existing building catalog.

Install Node.js 22 LTS or newer on the export computer for the optimizer. Both **Export + Bake Lighting** and the Windows bake launcher run it after the lighting bake. Run **Optimize-Campus.cmd** separately only when rebuilding the detail levels from a finished bake. When the campus has no baked scenery, the command exits before loading or installing the image-processing dependencies.

Protected landscape geometry retains its triangle count. It is stored once and shared across device profiles. Adaptive meshes have high, medium and low polygon budgets. Already simple geometry can have the same triangle count at multiple levels. Material-aware simplification gives alpha-cutout foliage a larger budget. The low tier can also simplify across disconnected foliage.

The viewer chooses before requesting landscape geometry. A small memory or CPU budget, software rendering, or data saver selects Low. Recognized higher-performance graphics with sufficient available CPU and memory hints select High (including GeForce RTX 3060 Ti). Other reported hardware generally selects Medium. When useful hints are unavailable the viewer selects Low. Switching buildings reuses the chosen campus geometry. If a requested detail file fails, the viewer tries lower levels.

Publish the complete new lighting revision and its lighting.json together with the updated viewer. Protected geometry and the high tier can increase download time. The previous campus benchmark applies only to its original overview.

Version 1.1.2 preserves ground colour atlases up to 4096 pixels and exports foliage cutouts with depth testing. The matching baker removes coincident original ground faces beneath their PBR-baked copy before calculating lighting.
