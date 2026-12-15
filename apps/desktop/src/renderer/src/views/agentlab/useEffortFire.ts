import { useEffect, useRef, type RefObject } from 'react';
import {
  EFFORT_BLUR_SHADER,
  EFFORT_COMP_SHADER,
  EFFORT_SIM_SHADER,
  EFFORT_VERT_SHADER,
} from './effortSliderShaders';

type Engine = {
  ensureLoop: () => void;
};

const MAX_IDLE_FRAMES = 180;

/**
 * 移植自 https://github.com/254558/claude-range-slider 的 WebGL2 火焰引擎。
 * 只在到达最高档时渲染；停止后继续跑 180 帧让余烬自然衰减，再停掉 rAF。
 */
export function useEffortFire(
  canvasRef: RefObject<HTMLCanvasElement | null>,
  active: boolean,
  progress: number,
) {
  const engineRef = useRef<Engine | null>(null);
  const activeRef = useRef(active);
  const progressRef = useRef(progress);
  const ultraStartRef = useRef<number | null>(null);

  useEffect(() => {
    if (!canvasRef.current) return;
    const canvas = canvasRef.current;

    let gl: WebGL2RenderingContext | null = null;
    try {
      gl = canvas.getContext('webgl2', {
        preserveDrawingBuffer: false,
        antialias: false,
        alpha: true,
        premultipliedAlpha: false,
      });
    } catch {
      gl = null;
    }
    if (!gl) return;
    const context = gl;
    const setProgram = context.useProgram.bind(context);

    let rafId: number | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let resizeDebounce: ReturnType<typeof setTimeout> | null = null;
    let loopRunning = false;
    let idleFrames = 0;
    let wasActive = false;

    let simProg: WebGLProgram | null = null;
    let blurProg: WebGLProgram | null = null;
    let compProg: WebGLProgram | null = null;
    let vao: WebGLVertexArrayObject | null = null;
    let vbo: WebGLBuffer | null = null;
    let programsReady = false;

    type Fbo = { fbo: WebGLFramebuffer; tex: WebGLTexture };
    let simA: Fbo | null = null;
    let simB: Fbo | null = null;
    let blurH: Fbo | null = null;
    let blurV: Fbo | null = null;

    const uniforms = {
      simTime: null as WebGLUniformLocation | null,
      simSlider: null as WebGLUniformLocation | null,
      simElapsed: null as WebGLUniformLocation | null,
      simBack: null as WebGLUniformLocation | null,
      blurDir: null as WebGLUniformLocation | null,
      blurExt: null as WebGLUniformLocation | null,
      blurTex: null as WebGLUniformLocation | null,
      blurRes: null as WebGLUniformLocation | null,
      compScene: null as WebGLUniformLocation | null,
      compGlow: null as WebGLUniformLocation | null,
    };

    function compileShader(type: number, source: string) {
      const shader = context.createShader(type);
      if (!shader) return null;
      context.shaderSource(shader, source);
      context.compileShader(shader);
      if (!context.getShaderParameter(shader, context.COMPILE_STATUS)) {
        console.error(context.getShaderInfoLog(shader));
        context.deleteShader(shader);
        return null;
      }
      return shader;
    }

    function linkProgram(vertexSource: string, fragmentSource: string) {
      const vertex = compileShader(context.VERTEX_SHADER, vertexSource);
      const fragment = compileShader(context.FRAGMENT_SHADER, fragmentSource);
      if (!vertex || !fragment) return null;
      const program = context.createProgram();
      if (!program) return null;
      context.attachShader(program, vertex);
      context.attachShader(program, fragment);
      context.bindAttribLocation(program, 0, 'a_pos');
      context.linkProgram(program);
      context.deleteShader(vertex);
      context.deleteShader(fragment);
      if (!context.getProgramParameter(program, context.LINK_STATUS)) {
        console.error(context.getProgramInfoLog(program));
        context.deleteProgram(program);
        return null;
      }
      return program;
    }

    function compilePrograms() {
      simProg = linkProgram(EFFORT_VERT_SHADER, EFFORT_SIM_SHADER);
      blurProg = linkProgram(EFFORT_VERT_SHADER, EFFORT_BLUR_SHADER);
      compProg = linkProgram(EFFORT_VERT_SHADER, EFFORT_COMP_SHADER);
      if (!simProg || !blurProg || !compProg) return;

      vao = context.createVertexArray();
      context.bindVertexArray(vao);
      vbo = context.createBuffer();
      context.bindBuffer(context.ARRAY_BUFFER, vbo);
      context.bufferData(
        context.ARRAY_BUFFER,
        new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
        context.STATIC_DRAW,
      );
      context.enableVertexAttribArray(0);
      context.vertexAttribPointer(0, 2, context.FLOAT, false, 0, 0);

      uniforms.simTime = context.getUniformLocation(simProg, 'u_time');
      uniforms.simSlider = context.getUniformLocation(simProg, 'u_slider');
      uniforms.simElapsed = context.getUniformLocation(simProg, 'u_elapsed');
      uniforms.simBack = context.getUniformLocation(simProg, 'u_back');
      uniforms.blurDir = context.getUniformLocation(blurProg, 'u_dir');
      uniforms.blurExt = context.getUniformLocation(blurProg, 'u_ext');
      uniforms.blurTex = context.getUniformLocation(blurProg, 'u_tex');
      uniforms.blurRes = context.getUniformLocation(blurProg, 'u_res');
      uniforms.compScene = context.getUniformLocation(compProg, 'u_scene');
      uniforms.compGlow = context.getUniformLocation(compProg, 'u_glow');

      programsReady = true;
    }

    function makeFbo(): Fbo | null {
      const fbo = context.createFramebuffer();
      const tex = context.createTexture();
      if (!fbo || !tex) return null;
      context.bindFramebuffer(context.FRAMEBUFFER, fbo);
      context.bindTexture(context.TEXTURE_2D, tex);
      context.texImage2D(
        context.TEXTURE_2D,
        0,
        context.RGBA,
        canvas.width,
        canvas.height,
        0,
        context.RGBA,
        context.UNSIGNED_BYTE,
        null,
      );
      context.texParameteri(context.TEXTURE_2D, context.TEXTURE_MIN_FILTER, context.LINEAR);
      context.texParameteri(context.TEXTURE_2D, context.TEXTURE_MAG_FILTER, context.LINEAR);
      context.texParameteri(context.TEXTURE_2D, context.TEXTURE_WRAP_S, context.CLAMP_TO_EDGE);
      context.texParameteri(context.TEXTURE_2D, context.TEXTURE_WRAP_T, context.CLAMP_TO_EDGE);
      context.framebufferTexture2D(
        context.FRAMEBUFFER,
        context.COLOR_ATTACHMENT0,
        context.TEXTURE_2D,
        tex,
        0,
      );
      context.clearColor(0, 0, 0, 1);
      context.clear(context.COLOR_BUFFER_BIT);
      return { fbo, tex };
    }

    function destroyFbo(entry: Fbo | null) {
      if (!entry) return;
      context.deleteFramebuffer(entry.fbo);
      context.deleteTexture(entry.tex);
    }

    function destroyFbos() {
      destroyFbo(simA);
      simA = null;
      destroyFbo(simB);
      simB = null;
      destroyFbo(blurH);
      blurH = null;
      destroyFbo(blurV);
      blurV = null;
    }

    function createFbos() {
      simA = makeFbo();
      simB = makeFbo();
      blurH = makeFbo();
      blurV = makeFbo();
    }

    function destroyPrograms() {
      if (simProg) {
        context.deleteProgram(simProg);
        simProg = null;
      }
      if (blurProg) {
        context.deleteProgram(blurProg);
        blurProg = null;
      }
      if (compProg) {
        context.deleteProgram(compProg);
        compProg = null;
      }
      if (vao) {
        context.deleteVertexArray(vao);
        vao = null;
      }
      if (vbo) {
        context.deleteBuffer(vbo);
        vbo = null;
      }
      programsReady = false;
    }

    function resize() {
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return;

      const dpr = window.devicePixelRatio || 1;
      const width = Math.round(rect.width * dpr);
      const height = Math.round(rect.height * dpr);
      if (width === canvas.width && height === canvas.height && simA && simB && blurH && blurV)
        return;

      canvas.width = width;
      canvas.height = height;
      destroyFbos();
      if (programsReady) createFbos();
    }

    function clearSim() {
      if (!simA || !simB) return;
      context.bindFramebuffer(context.FRAMEBUFFER, simA.fbo);
      context.clear(context.COLOR_BUFFER_BIT);
      context.bindFramebuffer(context.FRAMEBUFFER, simB.fbo);
      context.clear(context.COLOR_BUFFER_BIT);
    }

    function ensureLoop() {
      if (!programsReady) return;
      if (!simA || !simB || !blurH || !blurV) {
        resize();
        if (!simA || !simB || !blurH || !blurV) return;
      }
      if (loopRunning) {
        idleFrames = 0;
        return;
      }

      loopRunning = true;
      idleFrames = 0;
      wasActive = false;
      clearSim();
      rafId = requestAnimationFrame(render);
    }

    function render(time: number) {
      if (!loopRunning) return;
      const active = activeRef.current;

      if (!active && !wasActive) {
        if (++idleFrames > MAX_IDLE_FRAMES) {
          loopRunning = false;
          rafId = null;
          return;
        }
        rafId = requestAnimationFrame(render);
        return;
      }

      idleFrames = 0;

      if (
        !programsReady ||
        !simProg ||
        !blurProg ||
        !compProg ||
        !simA ||
        !simB ||
        !blurH ||
        !blurV
      ) {
        loopRunning = false;
        rafId = null;
        return;
      }

      if (active && !wasActive) clearSim();
      wasActive = active;

      const elapsed = active
        ? (performance.now() - (ultraStartRef.current ?? performance.now())) / 1000
        : -1;
      const slider = progressRef.current;

      context.viewport(0, 0, canvas.width, canvas.height);

      // Pass 1: 火焰模拟
      context.bindFramebuffer(context.FRAMEBUFFER, simB.fbo);
      setProgram(simProg);
      context.uniform1f(uniforms.simTime, time * 0.001);
      context.uniform1f(uniforms.simSlider, slider);
      context.uniform1f(uniforms.simElapsed, elapsed);
      context.activeTexture(context.TEXTURE0);
      context.bindTexture(context.TEXTURE_2D, simA.tex);
      context.uniform1i(uniforms.simBack, 0);
      context.drawArrays(context.TRIANGLES, 0, 6);

      // Pass 2: 水平高斯模糊
      setProgram(blurProg);
      context.uniform2f(uniforms.blurRes, canvas.width, canvas.height);
      context.bindFramebuffer(context.FRAMEBUFFER, blurH.fbo);
      context.uniform2f(uniforms.blurDir, 1.0, 0.0);
      context.uniform1f(uniforms.blurExt, 1.0);
      context.bindTexture(context.TEXTURE_2D, simB.tex);
      context.uniform1i(uniforms.blurTex, 0);
      context.drawArrays(context.TRIANGLES, 0, 6);

      // Pass 3: 垂直高斯模糊
      context.bindFramebuffer(context.FRAMEBUFFER, blurV.fbo);
      context.uniform2f(uniforms.blurDir, 0.0, 1.0);
      context.uniform1f(uniforms.blurExt, 0.0);
      context.bindTexture(context.TEXTURE_2D, blurH.tex);
      context.drawArrays(context.TRIANGLES, 0, 6);

      // Pass 4: 场景与辉光合成到屏幕
      context.bindFramebuffer(context.FRAMEBUFFER, null);
      setProgram(compProg);
      context.activeTexture(context.TEXTURE0);
      context.bindTexture(context.TEXTURE_2D, simB.tex);
      context.uniform1i(uniforms.compScene, 0);
      context.activeTexture(context.TEXTURE1);
      context.bindTexture(context.TEXTURE_2D, blurV.tex);
      context.uniform1i(uniforms.compGlow, 1);
      context.drawArrays(context.TRIANGLES, 0, 6);

      const previousA = simA;
      simA = simB;
      simB = previousA;

      rafId = requestAnimationFrame(render);
    }

    function onContextLost(event: Event) {
      event.preventDefault();
    }

    function onContextRestored() {
      programsReady = false;
      compilePrograms();
      if (!programsReady) return;
      resize();
      if (activeRef.current) ensureLoop();
    }

    canvas.addEventListener('webglcontextlost', onContextLost);
    canvas.addEventListener('webglcontextrestored', onContextRestored);

    compilePrograms();
    if (!programsReady) {
      canvas.removeEventListener('webglcontextlost', onContextLost);
      canvas.removeEventListener('webglcontextrestored', onContextRestored);
      return;
    }

    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        if (resizeDebounce) clearTimeout(resizeDebounce);
        resizeDebounce = setTimeout(resize, 80);
      });
      resizeObserver.observe(canvas);
    }

    resize();
    engineRef.current = { ensureLoop };

    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = null;
      if (resizeObserver) resizeObserver.disconnect();
      resizeObserver = null;
      if (resizeDebounce) clearTimeout(resizeDebounce);
      resizeDebounce = null;
      loopRunning = false;
      destroyFbos();
      destroyPrograms();
      canvas.removeEventListener('webglcontextlost', onContextLost);
      canvas.removeEventListener('webglcontextrestored', onContextRestored);
      if (engineRef.current) engineRef.current = null;
    };
  }, [canvasRef]);

  useEffect(() => {
    activeRef.current = active;
    if (active) {
      if (ultraStartRef.current === null) ultraStartRef.current = performance.now();
      engineRef.current?.ensureLoop();
    } else {
      ultraStartRef.current = null;
    }
  }, [active]);

  useEffect(() => {
    progressRef.current = progress;
  }, [progress]);
}
