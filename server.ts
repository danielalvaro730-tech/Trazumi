import 'dotenv/config';
import express from 'express';
import type { Request, Response } from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI, Type } from '@google/genai';
import {
  buildPortraitPrompt,
  buildScenePrompt,
  DEFAULT_TEXT_MODEL,
  generateRasterImage,
  ImageGenerationError,
} from './server/imageGeneration.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ALLOWED_IMAGE_HOST = 'lh3.googleusercontent.com';

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('GEMINI_API_KEY_MISSING');
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function validateAllowedImageUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'https:' || parsed.hostname !== ALLOWED_IMAGE_HOST) {
    throw new Error('DISALLOWED_IMAGE_HOST');
  }
  return parsed;
}

async function resolveImageToInlineData(
  source: string
): Promise<{ mimeType: string; data: string } | null> {
  if (!source || typeof source !== 'string') return null;

  const dataUrlMatch = source.match(
    /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=]+)$/i
  );
  if (dataUrlMatch) {
    const mimeType =
      dataUrlMatch[1].toLowerCase() === 'image/jpg'
        ? 'image/jpeg'
        : dataUrlMatch[1].toLowerCase();
    return { mimeType, data: dataUrlMatch[2] };
  }

  if (source.startsWith('https://')) {
    const url = validateAllowedImageUrl(source);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const resp = await fetch(url.toString(), { signal: controller.signal });
      if (!resp.ok) return null;
      const contentType = resp.headers.get('content-type') || 'image/jpeg';
      const mimeType = contentType.split(';')[0].trim().toLowerCase();
      if (!/^image\/(?:png|jpeg|webp)$/.test(mimeType)) return null;
      const buf = Buffer.from(await resp.arrayBuffer());
      return { mimeType, data: buf.toString('base64') };
    } finally {
      clearTimeout(timeout);
    }
  }

  return null;
}

function handleApiError(res: Response, err: unknown) {
  if (err instanceof ImageGenerationError) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  const message = err instanceof Error ? err.message : String(err);
  if (message === 'GEMINI_API_KEY_MISSING') {
    return res.status(503).json({
      error:
        'La clave de API de Gemini no está configurada en el panel Settings > Secrets.',
      code: 'API_KEY_MISSING',
    });
  }
  if (message.includes('403') || message.includes('PERMISSION_DENIED')) {
    return res.status(403).json({
      error:
        'Permiso denegado al consultar Gemini. Revisa tu clave de API en Settings > Secrets.',
      code: 'PERMISSION_DENIED',
    });
  }
  if (message.includes('404') || message.includes('NOT_FOUND')) {
    return res.status(502).json({
      error: 'El modelo configurado no está disponible. Revisa GEMINI_IMAGE_MODEL y GEMINI_TEXT_MODEL en el servidor.',
      code: 'MODEL_UNAVAILABLE',
    });
  }
  if (message.includes('API_KEY_INVALID')) {
    return res.status(400).json({
      error:
        'La clave de API no es válida. Revisa Settings > Secrets.',
      code: 'API_KEY_INVALID',
    });
  }
  if (message.includes('400') || message.includes('INVALID_ARGUMENT')) {
    return res.status(400).json({
      error: 'El proveedor rechazó la solicitud. Comprueba el formato de la foto y que el modelo configurado admita esta operación.',
      code: 'INVALID_REQUEST',
    });
  }
  if (message === 'DISALLOWED_IMAGE_HOST') {
    return res.status(400).json({ error: 'La imagen de referencia no tiene un origen permitido. Vuelve a subirla.', code: 'INVALID_IMAGE' });
  }
  if (message.includes('429') || message.includes('RESOURCE_EXHAUSTED')) {
    return res.status(429).json({
      error:
        'Se alcanzó temporalmente el límite de solicitudes. Espera unos segundos e inténtalo de nuevo.',
      code: 'RESOURCE_EXHAUSTED',
    });
  }
  console.error('TRAZUMI API error:', err);
  return res.status(500).json({
    error: 'No se pudo completar la generación con IA. Inténtalo de nuevo.',
    code: 'INTERNAL_ERROR',
  });
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '12mb' }));

  // Secure image proxy strictly for Stitch hotlinked assets (prevents Canvas CORS failures)
  app.get('/api/proxy-image', async (req: Request, res: Response) => {
    const urlParam = typeof req.query.url === 'string' ? req.query.url : '';
    if (!urlParam) {
      return res.status(400).json({ error: 'Missing url parameter' });
    }
    try {
      const targetUrl = validateAllowedImageUrl(urlParam);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 12000);
      const upstream = await fetch(targetUrl.toString(), {
        signal: controller.signal,
      });
      clearTimeout(timeout);

      if (!upstream.ok) {
        return res.status(upstream.status).send('Upstream image error');
      }
      const contentType =
        upstream.headers.get('content-type') || 'image/jpeg';
      const buffer = Buffer.from(await upstream.arrayBuffer());
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.send(buffer);
    } catch {
      return res.status(400).json({ error: 'Invalid or disallowed image URL' });
    }
  });

  // Redraw the actual reference with an image-generating model, never a color filter.
  app.post('/api/stylize-photo', async (req: Request, res: Response) => {
    try {
      const { photoUrl, styleId, likenessLevel, detailLevel, preservedTraits } = req.body ?? {};
      if (typeof photoUrl !== 'string' || !photoUrl.trim()) {
        return res.status(400).json({ error: 'Falta la imagen de referencia.', code: 'IMAGE_REQUIRED' });
      }
      if (typeof styleId !== 'string') {
        return res.status(400).json({ error: 'Selecciona un estilo de dibujo.', code: 'INVALID_STYLE' });
      }
      const prompt = buildPortraitPrompt({ styleId, likenessLevel, detailLevel, preservedTraits });
      const ai = getGeminiClient();
      const inline = await resolveImageToInlineData(photoUrl);
      if (!inline) {
        return res.status(400).json({ error: 'No se pudo leer la foto. Usa una imagen PNG, JPEG o WebP.', code: 'INVALID_IMAGE' });
      }
      const imageUrl = await generateRasterImage(ai, {
        parts: [
          { text: 'PHOTO REFERENCE — redraw this person and scene in the requested style:' },
          { inlineData: inline },
          { text: prompt },
        ],
      });
      return res.json({ imageUrl });
    } catch (err) {
      return handleApiError(res, err);
    }
  });

  // Analyze uploaded character portrait to keep visual consistency in Mode B scenes
  app.post('/api/analyze-character', async (req: Request, res: Response) => {
    try {
      const { photoUrl, styleName } = req.body as {
        photoUrl?: string;
        styleName?: string;
      };
      if (!photoUrl || typeof photoUrl !== 'string') {
        return res.status(400).json({ error: 'Falta la imagen de referencia.' });
      }

      const inline = await resolveImageToInlineData(photoUrl);
      if (!inline) {
        return res.status(400).json({ error: 'Formato de imagen no válido.' });
      }

      const ai = getGeminiClient();
      const response = await ai.models.generateContent({
        model: process.env.GEMINI_TEXT_MODEL?.trim() || DEFAULT_TEXT_MODEL,
        contents: {
          parts: [
            { inlineData: inline },
            {
              text: `Analiza a la persona de esta foto para recrearla como personaje ilustrado en estilo "${styleName || 'Animación'}". Describe de forma concisa y precisa en español su apariencia física observable (tono de piel, color/largo/peinado del cabello, barba o gafas si tiene, colores y tipo de vestimenta, expresión).`,
            },
          ],
        },
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              visualDescription: {
                type: Type.STRING,
                description:
                  'Concise Spanish visual traits description for drawing this character consistently in scenes.',
              },
              dominantColors: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: '3 to 4 hex color codes matching hair, skin, and outfit.',
              },
            },
            required: ['visualDescription', 'dominantColors'],
          },
        },
      });

      const parsed = JSON.parse(response.text ?? '{}') as {
        visualDescription?: string;
        dominantColors?: string[];
      };

      return res.json({
        visualDescription:
          parsed.visualDescription ||
          'Personaje estilizado conservando rasgos y vestuario de la foto.',
        dominantColors: parsed.dominantColors ?? [],
      });
    } catch (err) {
      return handleApiError(res, err);
    }
  });

  // Analyze uploaded reference photo in Mode B to extract exact scene prompt
  app.post('/api/analyze-scene-photo', async (req: Request, res: Response) => {
    try {
      const { photoUrl } = req.body as { photoUrl?: string };
      if (!photoUrl || typeof photoUrl !== 'string') {
        return res.status(400).json({ error: 'Falta la foto de escena.' });
      }

      const inline = await resolveImageToInlineData(photoUrl);
      if (!inline) {
        return res.status(400).json({ error: 'No se pudo leer la imagen subida.' });
      }

      const ai = getGeminiClient();
      const response = await ai.models.generateContent({
        model: process.env.GEMINI_TEXT_MODEL?.trim() || DEFAULT_TEXT_MODEL,
        contents: {
          parts: [
            { inlineData: inline },
            {
              text: 'Observa esta foto cuidadosamente. Describe en español qué acción o pose principal aparece (sujeto y qué está haciendo, objetos clave) y cómo es el entorno/iluminación/lugar para recrear exactamente esa misma escena con otro personaje animado.',
            },
          ],
        },
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              subject: {
                type: Type.STRING,
                description:
                  'Acción, pose y elementos principales que está haciendo la persona o sujeto en la foto (en español, frase corta y directa).',
              },
              environment: {
                type: Type.STRING,
                description:
                  'Lugar, fondo, iluminación y atmósfera exacta de la foto (en español).',
              },
              aspectRatio: {
                type: Type.STRING,
                description: 'Uno de: 9:16, 1:1, 16:9 según la orientación de la foto.',
              },
            },
            required: ['subject', 'environment', 'aspectRatio'],
          },
        },
      });

      const parsed = JSON.parse(response.text ?? '{}') as {
        subject?: string;
        environment?: string;
        aspectRatio?: string;
      };

      const ratio =
        parsed.aspectRatio === '16:9' || parsed.aspectRatio === '1:1'
          ? parsed.aspectRatio
          : '9:16';

      return res.json({
        subject: parsed.subject || 'recreando la pose de la foto de referencia',
        environment: parsed.environment || 'escenario fiel a la imagen subida',
        aspectRatio: ratio,
      });
    } catch (err) {
      return handleApiError(res, err);
    }
  });

  // Generate an actual image with the selected style and optional references.
  app.post('/api/generate-scene', async (req: Request, res: Response) => {
    try {
      const {
        subject,
        environment,
        styleId,
        styleName,
        aspectRatio,
        character,
        sceneReferenceUrl,
      } = req.body ?? {};

      if (
        (subject !== undefined && typeof subject !== 'string') ||
        (environment !== undefined && typeof environment !== 'string') ||
        (styleId !== undefined && typeof styleId !== 'string') ||
        (styleName !== undefined && typeof styleName !== 'string') ||
        (sceneReferenceUrl !== undefined && typeof sceneReferenceUrl !== 'string') ||
        (character != null && (
          typeof character !== 'object' || Array.isArray(character) ||
          ['name', 'avatarUrl', 'visualDescription'].some((key) =>
            character[key] !== undefined && typeof character[key] !== 'string'
          )
        ))
      ) {
        return res.status(400).json({ error: 'Los datos de la escena no son válidos.', code: 'INVALID_OPTIONS' });
      }
      if (!subject?.trim() && !environment?.trim() && !sceneReferenceUrl) {
        return res.status(400).json({ error: 'Describe la escena o sube una foto para recrear.', code: 'SCENE_REQUIRED' });
      }
      if (aspectRatio !== undefined && !['9:16', '1:1', '16:9'].includes(aspectRatio)) {
        return res.status(400).json({ error: 'El formato de imagen no es válido.', code: 'INVALID_ASPECT_RATIO' });
      }
      const prompt = buildScenePrompt({ subject, environment, styleId, styleName, character });
      const ai = getGeminiClient();
      const parts: Array<
        { text: string } | { inlineData: { mimeType: string; data: string } }
      > = [];

      if (character?.avatarUrl) {
        const charInline = await resolveImageToInlineData(character.avatarUrl);
        if (!charInline) {
          return res.status(400).json({ error: 'No se pudo leer la imagen del personaje. Vuelve a seleccionarlo.', code: 'INVALID_CHARACTER_IMAGE' });
        }
        parts.push({ text: `CHARACTER — identity reference for "${character.name || 'Personaje'}":` });
        parts.push({ inlineData: charInline });
      }
      if (sceneReferenceUrl) {
        const refInline = await resolveImageToInlineData(sceneReferenceUrl);
        if (!refInline) {
          return res.status(400).json({ error: 'No se pudo leer la foto de la escena. Vuelve a subirla.', code: 'INVALID_SCENE_IMAGE' });
        }
        parts.push({ text: 'SCENE — composition, action, pose and environment reference:' });
        parts.push({ inlineData: refInline });
      }
      parts.push({ text: prompt });
      const imageUrl = await generateRasterImage(ai, {
        parts,
        aspectRatio: aspectRatio ?? '9:16',
      });
      const title = [character?.name, subject?.trim() || 'Escena ilustrada'].filter(Boolean).join(' — ');
      return res.json({
        imageUrl,
        title,
        sceneSummary: [subject?.trim(), environment?.trim()].filter(Boolean).join(' · ') || 'Escena recreada a partir de la referencia.',
      });
    } catch (err) {
      return handleApiError(res, err);
    }
  });

  app.get('/api/health', (_req: Request, res: Response) => {
    return res.status(200).json({ status: 'ok' });
  });

  app.all('/api/*', (_req: Request, res: Response) => {
    return res.status(404).json({ error: 'Endpoint no encontrado' });
  });

  const httpServer = http.createServer(app);

  // Vite middleware in development, static dist/ in production
  const isProduction =
    process.env.NODE_ENV === 'production' ||
    process.env.npm_lifecycle_event === 'start';

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        allowedHosts: true,
        ws: { server: httpServer },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      const indexFile = path.join(distPath, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build not found');
      }
    });
  }

  const parsedPort = Number.parseInt(process.env.PORT ?? '', 10);
  const port =
    Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535
      ? parsedPort
      : 3000;

  httpServer.on('error', (err) => {
    console.error('TRAZUMI server error:', err);
    process.exit(1);
  });

  httpServer.listen(port, '0.0.0.0', () => {
    console.log(`TRAZUMI server listening on http://0.0.0.0:${port}`);
  });

  const shutdown = () => {
    httpServer.close(() => {
      process.exit(0);
    });
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

startServer().catch((err) => {
  console.error('Failed to start TRAZUMI server:', err);
  process.exit(1);
});
