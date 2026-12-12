# fiesta-votos

Votación anónima para una fiesta: cada uno entra desde el móvil con su nombre y pone nota del 1 al 10 a los demás en **Presentación**, **Postre** y **Disfraz**. La pantalla grande muestra el QR y, al final, revela los resultados.

- `index.html` — toda la web (sin build). Móvil: `/`. Pantalla grande: `/#pantalla`.
- `schema.sql` — tablas y funciones de Supabase.

## Puesta en marcha

Asistente guiado (Git Bash): `bash scripts/setup.sh`. Hace todo lo de abajo y comprueba cada paso.


1. Crea un proyecto en [Supabase](https://supabase.com). En **SQL Editor** pega `schema.sql`, cambia el PIN (`'CAMBIA-ESTE-PIN'`) por uno largo y aleatorio y ejecuta.
2. En **Settings > API** copia la *Project URL* y la clave *publishable/anon* y pégalas en `SUPABASE_URL` y `SUPABASE_KEY` al principio de `index.html`. La clave es pública por diseño: las tablas no se pueden leer desde fuera.
3. Publica la carpeta (Netlify Drop, GitHub Pages…).

## En la fiesta

- Pantalla grande: abre `/#pantalla` y pulsa *Pantalla completa*.
- Cada uno escanea el QR, pone su nombre y vota (no se puede votar a sí mismo). Se guarda solo; se puede cambiar hasta el revelado.
- Revelar: PIN + *Revelar resultados*. Avanza con *Siguiente* o la flecha derecha. Ganador por categoría = mejor media; general = suma de medias.
- *Reiniciar* (con PIN) borra participantes y votos.

## Anonimato

Desde la web nadie puede ver qué votó cada uno: solo sus propias notas y, tras revelar, las medias. Quien tenga acceso al panel de Supabase sí podría verlo.
