# Forge Spirits Acceptance

<img src="acceptance.png" alt="Огненный дух с мятной галочкой" width="96" height="96">

## Карточка GitHub App

**Описание**

> Forge Spirits публикует проверенные изменения в рабочей ветке выбранного репозитория и открывает pull request для ревью.

**Homepage URL** — [https://github.com/Jason1258t/opencode-worker/tree/release-1.0.0](https://github.com/Jason1258t/opencode-worker/tree/release-1.0.0)

В этой ветке находится README Forge Spirits со статусом выпуска и инструкциями по запуску. Ветка `main` пока описывает прежний OpenCode Worker. После переименования репозитория или смены основной ветки проверьте, что ссылка открывает актуальное описание Forge Spirits.

## Обновление оформления

1. В [настройках Forge Spirits Acceptance](https://github.com/settings/apps/forge-spirits-acceptance) сверьте название приложения. Сохраните описание и ссылку из карточки выше.
2. Загрузите [acceptance.png](acceptance.png) целиком, без увеличения. В круге должны помещаться верхушка пламени и правый край галочки.
3. Откройте настройки заново и проверьте сохранённые поля и логотип. При потере ответа сначала проверьте, какие изменения уже применились.

Для смены оформления сохраняйте имя, ключи, настройки OAuth, вебхуков и доступ к репозиториям без изменений. Действующие права и порядок работы с ключом описаны [в документации Worker](../../worker/gitremote/APP.md).

## Сборка иконки

[Исходник SVG](acceptance.svg) использует сетку 32×32, образ [духа из панели](../../frontend/public/spirit.svg) и [цвета интерфейса](../../frontend/src/theme.css). Мятная галочка отличает приложение приёмки от панели. В каталоге `docs/github-app` соберите PNG 512×512 через librsvg и проверьте круглую миниатюру через ImageMagick 7.

```sh
rsvg-convert acceptance.svg > acceptance.png
magick acceptance.png -resize 32x32 \
  \( +clone -fill black -colorize 100 -fill white -draw 'circle 15.5,15.5 15.5,0' \) \
  -alpha off -compose CopyOpacity -composite preview.png
```

Файл `preview.png` нужен только для локального просмотра.
