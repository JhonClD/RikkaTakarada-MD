# Comandos importados de Rikka-TakaradaMD

Se incorporó una copia de los plugins de `JhonClD/Rikka-TakaradaMD` dentro de
`cmds/imported-rikka/`, agrupada en carpetas como `anime/`, `downloads/`,
`group/`, `owner/`, `info/`, `media/`, `search/` y `tools/`. Esta estructura es
compatible con el cargador recursivo de comandos de este proyecto.

Los módulos auxiliares que esos plugins necesitan están en
`src/rikka-support/`. Las importaciones relativas fueron ajustadas al nuevo
lugar y los comandos anteriores de `cmds/` fueron retirados para conservar solo
esta colección importada.
