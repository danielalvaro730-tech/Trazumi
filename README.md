# TRAZUMI — corrección de generación de imágenes

## Causa del problema

El Modo A original no utilizaba un generador de imágenes: `stylizePhotoToCharacter()` dibujaba la foto en Canvas y aplicaba suavizado, cuantización de color, detección de bordes y superposiciones. Conservaba la estructura fotográfica, por lo que cambiar el estilo podía cambiar los colores sin redibujar el sujeto. Si el procesamiento fallaba, devolvía una muestra del catálogo.

El Modo B pedía a un modelo de texto que escribiera SVG. Las opciones de rasgos preservados del Modo A se guardaban, pero no llegaban a la generación.

## Cambios incluidos

- Modo A solicita `POST /api/stylize-photo` con la foto, el estilo, el parecido, el detalle y los rasgos seleccionados.
- El servidor utiliza un modelo que admite imágenes de entrada y salida. Las instrucciones piden reconstruir formas, rostro, pelo, ropa y sombras en el estilo elegido.
- Los diez estilos tienen instrucciones de dibujo diferenciadas. El parecido controla el reconocimiento del personaje, sin mezclar píxeles de la foto con el resultado.
- Modo B solicita una imagen real en lugar de código SVG. Distingue la referencia de personaje de la referencia de escena.
- Los clientes reciben `imageUrl` en formato raster PNG/JPEG/WebP. Las respuestas sin imagen y los errores se muestran como fallos; no se sustituyen por fotos del catálogo.
- Los ajustes de parecido y detalle generan una nueva ilustración. Al completarse, se actualizan el personaje y su entrada de galería.
- Si el almacenamiento del navegador falla, se muestra un aviso para que se descarguen las imágenes antes de cerrar o recargar.

## Configuración

Se recomienda Node.js 24 LTS. No se incluye ninguna clave de API.

1. Instala las dependencias con `npm install`.
2. Copia `.env.example` a `.env` en la raíz del proyecto.
3. Configura estas variables en el servidor:

```dotenv
GEMINI_API_KEY=tu_clave_de_gemini
GEMINI_IMAGE_MODEL=gemini-3.1-flash-image
GEMINI_TEXT_MODEL=gemini-4-hydrogen
```

La clave debe tener acceso al modelo de imágenes y la cuota necesaria. Las variables también se pueden definir directamente en el entorno de despliegue. En AI Studio, configura la clave en Settings > Secrets. No la pongas en variables `VITE_*` ni en código del navegador.

`dotenv/config` carga `.env`; el README anterior indicaba `.env.local`, que el servidor no cargaba automáticamente. Si ya tenías la clave en `.env.local`, trasládala a `.env` o define `GEMINI_API_KEY` en el entorno del servidor.

Inicia el entorno de desarrollo:

```bash
npm run dev
```

Para validar y ejecutar el proyecto compilado:

```bash
npm run lint
npm test
npm run build
npm start
```

La aplicación necesita el servidor Node: los endpoints de generación no funcionan si se publica únicamente la carpeta estática `dist`. El frontend y el backend de este paquete deben actualizarse juntos, porque el resultado de Modo B pasa de `svg` a `imageUrl`.

## Pruebas incluidas

`npm test` ejecuta 20 pruebas con el cliente de IA y `fetch` simulados. Las pruebas pueden ejecutarse con Node.js 24 sin instalar las dependencias de la aplicación.

Verifican el envío de la foto, el estilo y los ajustes; las referencias de personaje y escena; la petición de salida IMAGE; las diez direcciones artísticas; el rechazo de respuestas vacías, SVG y bloqueos; y la ausencia de sustituciones por imágenes de catálogo en la generación.

También se ha comprobado la sintaxis de `server.ts`, `server/imageGeneration.ts` y `src/utils/imageStylizer.ts` mediante `node --check`.

### Límites de la validación realizada

- La instalación de dependencias quedó bloqueada por una respuesta HTTP 403 del registro de npm. No se ha ejecutado la comprobación completa de tipos ni la compilación de Vite en este entorno.
- No se ha llamado a Gemini con una clave real. Las pruebas no certifican calidad visual, semejanza facial, latencia ni acceso al modelo en tu cuenta.
- Las instrucciones de estilo guían al modelo; no garantizan que todas las imágenes tengan exactamente el mismo acabado.

## Comprobación visual tras configurar la clave

1. Sube la misma foto y genera tres imágenes nuevas: Manga B/N, Comedia TV y Anime cinematográfico.
2. Comprueba que cambian el dibujo de las facciones, las formas del pelo, los contornos y las sombras, además de la paleta.
3. Marca las opciones de rasgos, pose, expresión y vestuario que te interesen y vuelve a generar.
4. Prueba un ajuste de parecido o detalle y comprueba que la nueva imagen también aparece en la galería.
5. Crea una escena con el personaje guardado; si usas una foto de escena, comprueba que el personaje aporta la identidad y la foto aporta la composición.

Las imágenes guardadas antes de la corrección siguen siendo resultados anteriores; para evaluar el cambio hay que generar imágenes nuevas. La galería sigue usando almacenamiento del navegador. Si aparece el aviso de guardado, exporta la imagen antes de cerrar o recargar.

## Fuentes de la integración

- [Gemini 3.1 Flash Image: entradas y salidas](https://aistudio.google.com/docs/models/gemini-3.1-flash-image).
- [Gemini 4 Hydrogen: análisis de texto e imágenes](https://aistudio.google.com/docs/models/gemini-4-hydrogen).
- [Referencia generateContent](https://aistudio.google.com/api-reference/generate-content).
- [Configuración del SDK JavaScript](https://googleapis.github.io/js-genai/release_docs/interfaces/types.GenerateContentConfig.html).

El proyecto original de AI Studio: https://ai.studio/apps/0dcfa0bd-047e-4843-9b5c-e5bd869baf60
