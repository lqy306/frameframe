import type {
  CameraTemplateDefinition,
  CameraTemplateResources,
  LoadedImage,
  Point,
} from "../config/types";

/**
 * 自定义相机模板：用户在浏览器本地上传"机身 + 液晶屏镂空"的透明 PNG，
 * 这里自动检测屏幕孔洞并生成与内置模板一致的资产（画布 1280×960）。
 * 所有处理都在当前页面完成，不依赖服务器。
 */

export const CUSTOM_CANVAS_WIDTH = 1280;
export const CUSTOM_CANVAS_HEIGHT = 960;
const TARGET_BODY_WIDTH = 1080;
const SCREEN_BLUR = 0.55;
const SHADOW_OFFSET = 18;
const SHADOW_RADIUS = 19;
const SHADOW_ALPHA = 0.5;
const MIN_HOLE_PIXELS = 10_000;
const MIN_RECT_FILL = 0.97;

export interface CustomCameraRequest {
  file: File;
  id: string;
  label: string;
  sharedBackgroundTexture: LoadedImage;
}

interface ScreenHole {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  count: number;
}

function createCanvas(width: number, height: number, readFrequently = false): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", readFrequently ? { willReadFrequently: true } : undefined);
  if (!context) throw new Error("当前浏览器无法创建模板画布。");
  return canvas;
}

async function decodeBitmap(file: File): Promise<ImageBitmap | HTMLImageElement> {
  if (typeof createImageBitmap === "function") {
    try {
      return await createImageBitmap(file);
    } catch {
      // Older Safari falls through to the Image path.
    }
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.decoding = "async";
    image.src = objectUrl;
    await image.decode();
    return image;
  } finally {
    globalThis.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
  }
}

/** 从机身内部找出最大的背景孔洞（即被抠空的液晶屏）。 */
function findLargestHole(alpha: Uint8ClampedArray, width: number, height: number): ScreenHole | null {
  const visited = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  let head = 0;
  let tail = 0;
  const enqueue = (index: number): void => {
    if (visited[index]) return;
    visited[index] = 1;
    queue[tail++] = index;
  };

  // 第一遍：从画布边框出发标记外部背景。
  for (let x = 0; x < width; x++) {
    if (alpha[x] <= 128) enqueue(x);
    if (alpha[(height - 1) * width + x] <= 128) enqueue((height - 1) * width + x);
  }
  for (let y = 0; y < height; y++) {
    if (alpha[y * width] <= 128) enqueue(y * width);
    if (alpha[y * width + width - 1] <= 128) enqueue(y * width + width - 1);
  }
  while (head < tail) {
    const index = queue[head++];
    const x = index % width;
    const y = (index / width) | 0;
    if (x > 0 && alpha[index - 1] <= 128) enqueue(index - 1);
    if (x + 1 < width && alpha[index + 1] <= 128) enqueue(index + 1);
    if (y > 0 && alpha[index - width] <= 128) enqueue(index - width);
    if (y + 1 < height && alpha[index + width] <= 128) enqueue(index + width);
  }

  // 第二遍：逐洞统计剩余背景分量，取最大者。
  let best: ScreenHole | null = null;
  for (let start = 0; start < width * height; start++) {
    if (visited[start] || alpha[start] > 128) continue;
    head = 0;
    tail = 0;
    enqueue(start);
    let count = 0;
    let minX = width;
    let minY = height;
    let maxX = 0;
    let maxY = 0;
    while (head < tail) {
      const index = queue[head++];
      count += 1;
      const x = index % width;
      const y = (index / width) | 0;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (x > 0 && alpha[index - 1] <= 128) enqueue(index - 1);
      if (x + 1 < width && alpha[index + 1] <= 128) enqueue(index + 1);
      if (y > 0 && alpha[index - width] <= 128) enqueue(index - width);
      if (y + 1 < height && alpha[index + width] <= 128) enqueue(index + width);
    }
    if (count > (best?.count ?? 0)) best = { minX, minY, maxX, maxY, count };
  }
  return best;
}

function detectScreenQuad(source: ImageBitmap | HTMLImageElement): [Point, Point, Point, Point] {
  const canvas = createCanvas(source.width, source.height, true);
  const context = canvas.getContext("2d")!;
  context.drawImage(source, 0, 0);
  const data = context.getImageData(0, 0, canvas.width, canvas.height);
  const alpha = data.data;
  const alphaChannel = new Uint8ClampedArray(canvas.width * canvas.height);
  for (let index = 0; index < alphaChannel.length; index++) alphaChannel[index] = alpha[index * 4 + 3];

  const hole = findLargestHole(alphaChannel, canvas.width, canvas.height);
  if (!hole || hole.count < MIN_HOLE_PIXELS) {
    throw new Error("未检测到液晶屏镂空区域。请上传屏幕区域为透明镂空的相机透明抠图（PNG）。");
  }
  const width = hole.maxX - hole.minX + 1;
  const height = hole.maxY - hole.minY + 1;
  const fill = hole.count / (width * height);
  if (fill < MIN_RECT_FILL) {
    throw new Error(`液晶屏镂空区域不是矩形（填充率 ${(fill * 100).toFixed(0)}%），无法生成模板。`);
  }
  return [
    { x: hole.minX, y: hole.minY },
    { x: hole.maxX, y: hole.minY },
    { x: hole.maxX, y: hole.maxY },
    { x: hole.minX, y: hole.maxY },
  ];
}

/** 快速水平+垂直线性模糊，近似 Python 端的 GaussianBlur。 */
function boxBlur(alpha: Float32Array, width: number, height: number, radius: number): Float32Array {
  const output = new Float32Array(alpha.length);
  const windowSize = radius * 2 + 1;
  // 水平方向。
  for (let y = 0; y < height; y++) {
    const rowStart = y * width;
    let sum = 0;
    for (let x = -radius; x <= radius; x++) sum += alpha[rowStart + Math.min(width - 1, Math.max(0, x))];
    for (let x = 0; x < width; x++) {
      output[rowStart + x] = sum / windowSize;
      const remove = alpha[rowStart + Math.max(0, x - radius)];
      const add = alpha[rowStart + Math.min(width - 1, x + radius + 1)];
      sum += add - remove;
    }
  }
  // 垂直方向。
  const result = new Float32Array(alpha.length);
  for (let x = 0; x < width; x++) {
    let sum = 0;
    for (let y = -radius; y <= radius; y++) sum += output[Math.min(height - 1, Math.max(0, y)) * width + x];
    for (let y = 0; y < height; y++) {
      result[y * width + x] = sum / windowSize;
      const remove = output[Math.max(0, y - radius) * width + x];
      const add = output[Math.min(height - 1, y + radius + 1) * width + x];
      sum += add - remove;
    }
  }
  return result;
}

function alphaToCanvas(alpha: Float32Array | Uint8ClampedArray, width: number, height: number): HTMLCanvasElement {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d")!;
  const imageData = context.createImageData(width, height);
  const pixels = imageData.data;
  for (let index = 0; index < width * height; index++) {
    const value = Math.max(0, Math.min(255, Math.round(alpha[index])));
    pixels[index * 4] = 0;
    pixels[index * 4 + 1] = 0;
    pixels[index * 4 + 2] = 0;
    pixels[index * 4 + 3] = value;
  }
  context.putImageData(imageData, 0, 0);
  return canvas;
}

function toLoaded(canvas: HTMLCanvasElement): LoadedImage {
  return { source: canvas, width: canvas.width, height: canvas.height };
}

export async function createCustomCameraTemplate(request: CustomCameraRequest): Promise<CameraTemplateResources> {
  const { file, id, label, sharedBackgroundTexture } = request;
  const source = await decodeBitmap(file);
  const sourceWidth = source.width;
  const sourceHeight = source.height;
  if (!sourceWidth || !sourceHeight) throw new Error("图片尺寸无效。");

  const sourceQuad = detectScreenQuad(source);

  // 机身边界：不透明像素范围。
  const scan = createCanvas(sourceWidth, sourceHeight, true);
  const scanContext = scan.getContext("2d")!;
  scanContext.drawImage(source, 0, 0);
  const scanPixels = scanContext.getImageData(0, 0, sourceWidth, sourceHeight).data;
  let minX = sourceWidth;
  let minY = sourceHeight;
  let maxX = 0;
  let maxY = 0;
  for (let y = 0; y < sourceHeight; y++) {
    for (let x = 0; x < sourceWidth; x++) {
      if (scanPixels[(y * sourceWidth + x) * 4 + 3] > 128) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (minX >= maxX || minY >= maxY) throw new Error("图片中没有相机机身内容。");

  const bodyWidth = maxX - minX + 1;
  const bodyHeight = maxY - minY + 1;
  const scale = TARGET_BODY_WIDTH / bodyWidth;
  const targetHeight = Math.round(bodyHeight * scale);
  const bodyLeft = (CUSTOM_CANVAS_WIDTH - TARGET_BODY_WIDTH) / 2;
  const bodyTop = Math.max(0, (CUSTOM_CANVAS_HEIGHT - targetHeight) / 2);

  const mapPoint = (point: Point): Point => ({
    x: Math.round(bodyLeft + (point.x - minX) * scale),
    y: Math.round(bodyTop + (point.y - minY) * scale),
  });
  const screenQuad = sourceQuad.map(mapPoint) as [Point, Point, Point, Point];
  const screenWidth = Math.max(1, screenQuad[1].x - screenQuad[0].x);
  const screenHeight = Math.max(1, screenQuad[3].y - screenQuad[0].y);

  // cameraRgba：按机身边界裁剪并缩放到 1280×960 画布。
  const cameraRgba = createCanvas(CUSTOM_CANVAS_WIDTH, CUSTOM_CANVAS_HEIGHT, true);
  const rgbaContext = cameraRgba.getContext("2d")!;
  rgbaContext.imageSmoothingEnabled = true;
  rgbaContext.imageSmoothingQuality = "high";
  rgbaContext.drawImage(source, minX, minY, bodyWidth, bodyHeight, bodyLeft, bodyTop, TARGET_BODY_WIDTH, targetHeight);

  // cameraMask：alpha 通道。
  const cameraAlpha = rgbaContext.getImageData(0, 0, CUSTOM_CANVAS_WIDTH, CUSTOM_CANVAS_HEIGHT).data;
  const maskChannel = new Uint8ClampedArray(CUSTOM_CANVAS_WIDTH * CUSTOM_CANVAS_HEIGHT);
  for (let index = 0; index < maskChannel.length; index++) maskChannel[index] = cameraAlpha[index * 4 + 3];
  const cameraMask = alphaToCanvas(maskChannel, CUSTOM_CANVAS_WIDTH, CUSTOM_CANVAS_HEIGHT);

  // shadowLayer：机身向下偏移并模糊。
  const shifted = new Float32Array(CUSTOM_CANVAS_WIDTH * CUSTOM_CANVAS_HEIGHT);
  for (let y = 0; y < CUSTOM_CANVAS_HEIGHT - SHADOW_OFFSET; y++) {
    const sourceRow = y * CUSTOM_CANVAS_WIDTH;
    const targetRow = (y + SHADOW_OFFSET) * CUSTOM_CANVAS_WIDTH;
    for (let x = 0; x < CUSTOM_CANVAS_WIDTH; x++) shifted[targetRow + x] = maskChannel[sourceRow + x];
  }
  const blurred = boxBlur(shifted, CUSTOM_CANVAS_WIDTH, CUSTOM_CANVAS_HEIGHT, SHADOW_RADIUS);
  for (let index = 0; index < blurred.length; index++) blurred[index] *= SHADOW_ALPHA;
  const shadowLayer = alphaToCanvas(blurred, CUSTOM_CANVAS_WIDTH, CUSTOM_CANVAS_HEIGHT);
  const shadowMask = alphaToCanvas(shifted, CUSTOM_CANVAS_WIDTH, CUSTOM_CANVAS_HEIGHT);

  // backgroundMask：机身之外。
  const backgroundMask = alphaToCanvas(
    maskChannel.map((value) => 255 - value),
    CUSTOM_CANVAS_WIDTH,
    CUSTOM_CANVAS_HEIGHT,
  );

  // screenMask：屏幕多边形（轻微柔边）。
  const screenMask = createCanvas(CUSTOM_CANVAS_WIDTH, CUSTOM_CANVAS_HEIGHT);
  const maskContext = screenMask.getContext("2d")!;
  maskContext.beginPath();
  maskContext.moveTo(screenQuad[0].x, screenQuad[0].y);
  screenQuad.slice(1).forEach((point) => maskContext.lineTo(point.x, point.y));
  maskContext.closePath();
  maskContext.fillStyle = "#fff";
  maskContext.filter = `blur(${SCREEN_BLUR}px)`;
  maskContext.fill();
  maskContext.filter = "none";

  // screenShading：垂直明暗渐变，尺寸等于屏幕渲染尺寸。
  const screenShading = createCanvas(screenWidth, screenHeight);
  const shadingContext = screenShading.getContext("2d")!;
  const gradient = shadingContext.createLinearGradient(0, 0, 0, screenHeight);
  gradient.addColorStop(0, "#d8d8d8");
  gradient.addColorStop(1, "#f4f4f4");
  shadingContext.fillStyle = gradient;
  shadingContext.fillRect(0, 0, screenWidth, screenHeight);

  // reference：浅色渐变底 + 阴影，用于“原版轻度融合”背景。
  const reference = createCanvas(CUSTOM_CANVAS_WIDTH, CUSTOM_CANVAS_HEIGHT);
  const referenceContext = reference.getContext("2d")!;
  const base = referenceContext.createLinearGradient(0, 0, 0, CUSTOM_CANVAS_HEIGHT);
  base.addColorStop(0, "#eeeeee");
  base.addColorStop(1, "#d9d9d9");
  referenceContext.fillStyle = base;
  referenceContext.fillRect(0, 0, CUSTOM_CANVAS_WIDTH, CUSTOM_CANVAS_HEIGHT);
  referenceContext.drawImage(shadowLayer, 0, 0);

  // 占位路径：自定义模板的资源已在内存中，不会被再次加载。
  const placeholders = {
    reference: `cameras/${id}/reference.jpg`,
    cameraRgba: `cameras/${id}/camera_rgba.png`,
    cameraMask: `cameras/${id}/camera_mask.png`,
    shadowLayer: `cameras/${id}/shadow_layer.png`,
    shadowMask: `cameras/${id}/shadow_mask.png`,
    backgroundMask: `cameras/${id}/background_mask.png`,
    screenMask: `cameras/${id}/screen_mask.png`,
    backgroundTexture: "background_texture.png",
    screenShading: `cameras/${id}/screen_shading.png`,
  };
  const definition: CameraTemplateDefinition = {
    id,
    label,
    screenQuad,
    screenRenderSize: { width: screenWidth, height: screenHeight },
    assets: placeholders,
  };
  return {
    definition,
    reference: toLoaded(reference),
    cameraRgba: toLoaded(cameraRgba),
    cameraMask: toLoaded(cameraMask),
    shadowLayer: toLoaded(shadowLayer),
    shadowMask: toLoaded(shadowMask),
    backgroundMask: toLoaded(backgroundMask),
    screenMask: toLoaded(screenMask),
    backgroundTexture: sharedBackgroundTexture,
    screenShading: toLoaded(screenShading),
  };
}
