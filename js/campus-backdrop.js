import * as THREE from '../vendor/three/three.module.js';

// Save the displayed campus and its depth buffer after a static camera frame.
// Reusing these pixels keeps a walk cycle from redrawing millions of tree triangles.
export class CampusBackdrop {
  constructor() {
    this.valid = false;
    this.supported = true;
  }

  release() {
    this.target?.dispose();
    this.target = null;
    this.valid = false;
  }

  capture(renderer) {
    if (!this.supported) return;
    const gl = renderer.getContext();
    const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
    if (!w || !h || w * h > 4_194_304) { this.release(); return; }
    const changed = !this.target || this.target.width !== w || this.target.height !== h;
    if (changed) {
      this.release();
      const depthBits = gl.getParameter(gl.DEPTH_BITS);
      const stencil = gl.getContextAttributes()?.stencil === true;
      const type = stencil ? THREE.UnsignedInt248Type : depthBits === 16 ? THREE.UnsignedShortType :
        depthBits === 32 ? THREE.FloatType : THREE.UnsignedIntType;
      const depth = new THREE.DepthTexture(w, h, type);
      depth.format = stencil ? THREE.DepthStencilFormat : THREE.DepthFormat;
      this.target = new THREE.WebGLRenderTarget(w, h, {depthTexture: depth, stencilBuffer: stencil,
        minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false});
    }

    try {
      // WebGL2 resolves an antialiased default framebuffer on this copy. Bind
      // the target through Three so its following setRenderTarget restores both bindings.
      renderer.setRenderTarget(this.target);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      gl.blitFramebuffer(0,0,w,h, 0,0,w,h, gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT, gl.NEAREST);
      // Some browser/GPU combinations use incompatible depth formats. Use
      // regular scene rendering there. Only check at allocation, off the hot path.
      if (changed && gl.getError() !== gl.NO_ERROR) this.supported = false;
    } finally {
      renderer.setRenderTarget(null);
    }
    if (!this.supported) { this.release(); return; }
    this.valid = true;
  }

  restore(renderer) {
    if (!this.screen) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute([-1,-1, 3,-1, -1,3], 2));
      const material = new THREE.RawShaderMaterial({
        glslVersion: THREE.GLSL3, uniforms: {pixels: {value: null}, depths: {value: null}},
        depthFunc: THREE.AlwaysDepth, depthTest: true, depthWrite: true, blending: THREE.NoBlending,
        vertexShader: 'in vec2 position; void main(){ gl_Position = vec4(position, 0.0, 1.0); }',
        fragmentShader: `precision highp float;
          uniform highp sampler2D pixels;
          uniform highp sampler2D depths;
          out vec4 outputColor;
          void main() {
            ivec2 pixel = ivec2(gl_FragCoord.xy);
            outputColor = texelFetch(pixels, pixel, 0);
            gl_FragDepth = texelFetch(depths, pixel, 0).r;
          }`,
      });
      this.quad = new THREE.Mesh(geometry, material);
      this.quad.frustumCulled = false;
      this.screen = new THREE.Scene();
      this.screen.add(this.quad);
      this.camera = new THREE.Camera();
    }
    this.quad.material.uniforms.pixels.value = this.target.texture;
    this.quad.material.uniforms.depths.value = this.target.depthTexture;
    renderer.render(this.screen, this.camera);
  }
}
