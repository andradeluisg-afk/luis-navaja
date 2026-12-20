# Luis Navaja

Navaja suiza personal en formato **PWA instalable** publicada en **GitHub Pages**, con curador automático de noticias & trivia ejecutándose en **GitHub Actions** (cero API keys en el navegador).

## URL en vivo
https://andradeluisg-afk.github.io/luis-navaja/

## Instalar en el móvil (PWA)
- **Android (Chrome):** abre la URL y toca el botón **📲** arriba a la derecha o el menú **⋮ → Instalar aplicación**.
- **iPhone (Safari):** abre la URL, toca **Compartir (□↑)** y elige **Agregar a pantalla de inicio**.

## Seguridad de API keys
- `GEMINI_API_KEY` y `REQUESTY_API_KEY` se almacenan únicamente como **GitHub Actions Secrets** cifrados.
- El workflow [`.github/workflows/update-news.yml`](.github/workflows/update-news.yml) se ejecuta cada 3 horas (y bajo demanda con *Run workflow*), descarga Hacker News y 5 feeds RSS, cura los datos con failover automático **Gemini ↔ Requesty** y actualiza `data/news.json`.
- Tus tareas, notas, hábitos, gastos y claves del vault permanecen 100% locales en el dispositivo (`localStorage`).
