# Device-specific campus landscapes

Install the matching Blender exporter and copy the website update into the root of the existing Stratum project. In Blender, mark the landscape parent **Keep geometry** and its trees and bushes **Adaptive detail**. Existing Landscape assignments protect geometry on the next export. Old, already published overviews continue using their existing model until you re-export and bake.

Choose **Export + Bake Lighting**. Install Node.js 22 LTS or newer on the export computer for the optimizer. The Windows bake launcher also runs the optimizer automatically. To regenerate just the optimized files from a classified bake, run **Optimize-Campus.cmd**, or run the following from the project directory.

```sh
npm --prefix tools/campus-overview ci
node tools/campus-overview/build.mjs
```

Protected landscape geometry retains its triangle count. It is stored once and shared across device profiles. Adaptive meshes have high, medium and low polygon budgets. Already simple geometry can have the same triangle count at multiple levels. Material-aware simplification gives alpha-cutout foliage a larger budget. The low tier can also simplify across disconnected foliage.

The viewer chooses before requesting landscape geometry. A small memory or CPU budget, software rendering, or data saver selects Low. Recognized higher-performance graphics with sufficient available CPU and memory hints select High (including GeForce RTX 3060 Ti). Other reported hardware generally selects Medium. When useful hints are unavailable the viewer selects Low. Switching buildings reuses the chosen campus geometry. If a requested detail file fails, the viewer tries lower levels.

Publish the complete new lighting revision and its lighting.json together with the updated viewer. Protected geometry and the high tier can increase download time. The previous campus benchmark applies only to its original overview.
