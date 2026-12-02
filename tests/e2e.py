# Сквозная проверка в браузере: водитель и пассажир проходят всю поездку.
# Нужен запущенный tests/dev_server.ts на :8787.
import re, sys, time
from playwright.sync_api import sync_playwright, expect

BASE = "http://localhost:8787/"
A = dict(latitude=48.4300, longitude=34.9850)
B = dict(latitude=48.4647, longitude=35.0462)
P = dict(latitude=48.4335, longitude=34.9905)
D = dict(latitude=48.4620, longitude=35.0400)
SHOTS = "/tmp/shots/"
ML = "/tmp/node_modules/maplibre-gl/dist/maplibre-gl"
errors = []

def ctx(browser, who, geo):
    c = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2,
                            geolocation=geo, permissions=["geolocation"], locale="ru-RU")
    # Telegram в песочнице недоступен. Библиотеку карты отдаём с диска, вместо стиля улиц — пустой фон
    # (плитки недоступны), чтобы проверить, как рисуются маршрут, пробки и точки.
    c.route(re.compile(r"https://telegram\.org/.*"), lambda r: r.abort())
    c.route(re.compile(r"https://unpkg\.com/.*"), lambda r: r.fulfill(path=ML + (".js" if r.request.url.endswith(".js") else ".css"),
            content_type="text/javascript" if r.request.url.endswith(".js") else "text/css"))
    c.route(re.compile(r"https://tiles\.openfreemap\.org/.*"), lambda r: r.abort())
    c.route(re.compile(r"https://tiles\.openfreemap\.org/styles/.*"), lambda r: r.fulfill(content_type="application/json",
            body='{"version":8,"sources":{},"layers":[{"id":"bg","type":"background","paint":{"background-color":"#e8eef2"}}]}'))
    p = c.new_page()
    p.on("pageerror", lambda e: errors.append(f"{who}: {e}"))
    p.on("console", lambda m: m.type == "error" and "ERR_FAILED" not in m.text and errors.append(f"{who} console: {m.text}"))
    # Подтверждение про подозрительный GPS отклоняем (берём новую точку), остальные — принимаем.
    p.on("dialog", lambda d: d.dismiss() if "GPS" in d.message else d.accept())
    p.goto(BASE + "?as=" + who)
    return c, p

def shot(p, name):
    p.screenshot(path=SHOTS + name + ".png")

with sync_playwright() as pw:
    br = pw.chromium.launch(args=["--use-gl=swiftshader", "--enable-webgl", "--ignore-gpu-blocklist"])
    dc, drv = ctx(br, "1001", A)
    pc, pas = ctx(br, "2002", P)

    # ── водитель: регистрация ──
    expect(drv.get_by_text("По пути", exact=True)).to_be_visible()
    shot(drv, "01_welcome")
    drv.get_by_role("link", name="Начать").click()
    expect(drv.get_by_text("Номер подтверждён через Telegram")).to_be_visible()
    drv.get_by_role("button", name="Водитель").click()
    drv.get_by_label("Марка").fill("Skoda")
    # подсказки моделей появились для выбранной марки
    assert drv.locator("#dl-models option[value='Octavia']").count() == 1
    drv.get_by_label("Модель").fill("Octavia")
    drv.get_by_role("button", name="Серый").click()
    drv.get_by_label("Госномер").fill("AE 1234 XX")
    drv.get_by_label("Принимаю правила").check()
    shot(drv, "02_register_driver")
    drv.get_by_role("button", name="Готово").click()

    # ── водитель: маршрут ──
    expect(drv.get_by_role("heading", name="Куда вы едете?")).to_be_visible()
    drv.get_by_role("button", name="Гео сейчас").nth(0).click()
    # адрес по координатам подставился сам
    expect(drv.get_by_role("textbox", name="Откуда", exact=True)).to_have_value("вулиця Тестова, 1", timeout=10000)
    drv.get_by_role("textbox", name="Откуда", exact=True).fill("ж/м Победа")
    drv.get_by_role("heading", name="Куда вы едете?").click()
    dc.set_geolocation(B)
    drv.get_by_role("button", name="Гео сейчас").nth(1).click()
    expect(drv.get_by_role("textbox", name="Куда", exact=True)).to_have_value("вулиця Тестова, 1", timeout=10000)
    drv.get_by_role("textbox", name="Куда", exact=True).fill("Центр")
    drv.get_by_role("heading", name="Куда вы едете?").click()
    # Варианты маршрута с пробками, выбираем второй
    expect(drv.get_by_role("button", name=re.compile("Вариант 1.*пробки \\+4 мин"))).to_be_visible(timeout=10000)
    drv.get_by_role("button", name=re.compile("Вариант 2")).click()
    expect(drv.get_by_role("button", name=re.compile("Вариант 2"))).to_have_attribute("aria-pressed", "true")
    expect(drv.locator("#topmap canvas")).to_be_visible(timeout=15000)
    drv.wait_for_timeout(1500)
    shot(drv, "03a_driver_map")
    # Карта для выбора точки открывается и закрывается
    drv.get_by_role("button", name="На карте").nth(0).click()
    expect(drv.get_by_text("Сдвиньте карту")).to_be_visible(timeout=20000)
    drv.locator(".sheet").get_by_role("button", name="Отменить").click()
    drv.get_by_role("button", name="Уменьшить цену").click()
    expect(drv.get_by_role("button", name="Сейчас", exact=True)).to_have_attribute("aria-pressed", "true")
    expect(drv.get_by_role("button", name="Для чемодана")).to_have_attribute("aria-pressed", "true")
    shot(drv, "03_driver_route")
    drv.get_by_role("button", name="Опубликовать маршрут").click()
    expect(drv.get_by_role("heading", name="Запросы по пути")).to_be_visible()
    expect(drv.get_by_text("Пока запросов нет")).to_be_visible()

    # ── пассажир: регистрация и сохранённая точка «Дом» с фото ──
    pas.get_by_role("link", name="Начать").click()
    pas.get_by_label("Принимаю правила").check()
    pas.get_by_role("button", name="Готово").click()
    expect(pas.get_by_role("heading", name="Куда едем?")).to_be_visible()
    pas.get_by_role("link", name="← Назад").click()
    pas.get_by_role("link", name="Мои точки").click()
    pas.get_by_role("link", name="Добавить точку").click()
    pas.get_by_role("button", name="Гео сейчас").click()
    pas.get_by_role("textbox", name="Место", exact=True).fill("Дом")
    pas.get_by_label("Как вас найти").fill("Вход в супермаркет, синий навес, рядом остановка")
    with pas.expect_file_chooser() as fc:
        pas.get_by_role("button", name="Добавить фото места").click()
    fc.value.set_files("/tmp/place.jpg")
    expect(pas.get_by_role("button", name="Сменить фото")).to_be_visible()
    shot(pas, "04_place_edit")
    pas.get_by_role("button", name="Сохранить").click()
    expect(pas.get_by_role("heading", name="Мои точки")).to_be_visible()
    expect(pas.locator(".card").get_by_text("Вход в супермаркет, синий навес, рядом остановка")).to_be_visible()
    expect(pas.locator(".card img")).to_be_visible()
    shot(pas, "05_places")

    # ── пассажир: заявка ──
    pas.get_by_role("link", name="← Назад").click()
    pas.get_by_role("link", name=re.compile("Мне нужно доехать")).click()
    pas.get_by_role("button", name="Мои точки").nth(0).click()
    pas.locator(".sheet").get_by_role("button", name=re.compile("^Дом")).click()
    pas.get_by_role("textbox", name="Куда", exact=True).fill("Мост")
    pas.get_by_role("option", name=re.compile("ТЦ Мост-Сіті")).click()
    expect(pas.get_by_text(re.compile("Ваша поездка"))).to_be_visible(timeout=10000)
    expect(pas.get_by_text(re.compile("6,8 км"))).to_be_visible()
    pas.get_by_role("button", name="Чемодан", exact=True).click()
    pas.get_by_role("button", name="Через 15 мин").click()
    expect(pas.get_by_text(re.compile("Нужно в"))).to_be_visible()
    pas.get_by_role("button", name="Сейчас", exact=True).click()
    pas.wait_for_timeout(500)
    shot(pas, "06_request")
    pas.get_by_role("button", name="Найти машину").click()
    expect(pas.get_by_text("Олег")).to_be_visible()
    expect(pas.get_by_text("новичок")).to_be_visible()
    expect(pas.get_by_text("Skoda Octavia, серый")).to_be_visible()
    expect(pas.get_by_text(re.compile("пешком \\d+ м до маршрута"))).to_be_visible()
    shot(pas, "07_matches")
    pas.locator(".card").first.get_by_role("button").first.click()

    # ── поездка: ожидание → водитель берёт ──
    expect(pas.get_by_text("Ждём ответа водителя")).to_be_visible()
    expect(drv.get_by_text("Марина")).to_be_visible(timeout=10000)
    expect(drv.get_by_text("багаж: чемодан")).to_be_visible()
    shot(drv, "08_driver_requests")
    drv.get_by_role("button", name="Взять").click()
    expect(drv.get_by_role("link", name="Открыть чат")).to_be_visible()
    expect(pas.get_by_role("link", name="Позвонить")).to_be_visible(timeout=10000)
    expect(pas.get_by_text("AE 1234 XX")).to_be_visible()
    expect(pas.get_by_text(re.compile("Подойдите к точке встречи"))).to_be_visible()

    # ── чат и офлайн-очередь ──
    pas.get_by_label("Сообщение").fill("Стою под синим навесом")
    pas.get_by_role("button", name="Отправить").click()
    expect(pas.locator(".msg").get_by_text("Стою под синим навесом")).to_be_visible()
    pas.wait_for_timeout(1500)
    expect(pas.locator(".msg").get_by_text("Стою под синим навесом")).to_be_visible()  # не пропадает после отправки
    pas.get_by_role("button", name="Геопозиция").click()
    expect(pas.locator(".msg").get_by_text("Геопозиция")).to_be_visible(timeout=15000)
    pc.set_offline(True)
    pas.get_by_role("button", name="Я на месте").click()
    expect(pas.get_by_text("ждёт сети")).to_be_visible()
    shot(pas, "09_chat_offline")
    pc.set_offline(False)
    expect(pas.get_by_text("ждёт сети")).to_have_count(0, timeout=15000)

    drv.get_by_role("link", name="Открыть чат").click()
    expect(drv.locator(".msg").get_by_text("Стою под синим навесом")).to_be_visible(timeout=10000)
    expect(drv.locator(".msg").get_by_text("Я на месте")).to_be_visible()
    expect(drv.locator("#head img.photo")).to_be_visible(timeout=10000)  # фото места посадки
    drv.get_by_label("Сообщение").fill("Вижу навес, буду через 5 минут")
    drv.keyboard.press("Enter")
    expect(pas.locator(".msg").get_by_text("Вижу навес")).to_be_visible(timeout=10000)
    shot(drv, "10_chat_driver")
    shot(pas, "11_chat_passenger")

    # ── завершение и отзывы с обеих сторон ──
    pas.get_by_role("button", name="Поездка окончена").click()
    expect(pas.get_by_role("heading", name="Как прошла поездка?")).to_be_visible()
    pas.get_by_role("button", name="Аккуратно водит").click()
    pas.get_by_role("button", name="Оценка 4 из 5").click()
    shot(pas, "12_rate")
    pas.get_by_role("button", name="Отправить", exact=True).click()
    expect(pas.get_by_role("link", name=re.compile("Мне нужно доехать"))).to_be_visible()

    drv.goto(BASE + "?as=1001#/")
    drv.get_by_role("link", name=re.compile("Оцените поездку")).click()
    drv.get_by_role("button", name="Легко найти").click()
    drv.get_by_role("button", name="Отправить", exact=True).click()
    expect(drv.get_by_role("link", name=re.compile("Я еду на машине"))).to_be_visible()
    drv.reload()
    expect(drv.get_by_text("★ 4,0")).to_be_visible(timeout=10000)  # отзыв открылся: оценили оба
    shot(drv, "13_home_driver")

    # Администрирование (в локальном запуске администратор — водитель 1001)
    drv.get_by_role("link", name=re.compile("Администрирование")).click()
    expect(drv.get_by_text("Пользователи")).to_be_visible(timeout=10000)
    expect(drv.get_by_text("Часы пик (заявки за 30 дней)")).to_be_visible()
    drv.get_by_label("Общая группа").fill("http://bad.example")
    drv.get_by_role("button", name="Сохранить").click()
    expect(drv.get_by_text("Ссылка должна быть на Telegram")).to_be_visible()
    drv.get_by_label("Общая группа").fill("https://t.me/poputi_dnipro")
    drv.get_by_label("Группа водителей").fill("https://t.me/+Drivers123")
    drv.get_by_role("button", name="Сохранить").click()
    expect(drv.get_by_text("Сохранено")).to_be_visible()
    drv.get_by_role("button", name="Включить").click()
    expect(drv.get_by_role("button", name="Выключить")).to_be_visible()
    drv.wait_for_timeout(500)
    drv.screenshot(path=SHOTS + "15_admin.png", full_page=True)
    drv.get_by_role("link", name="← Назад").click()
    expect(drv.get_by_role("button", name="Группа водителей")).to_be_visible()
    expect(drv.get_by_role("button", name="Написать в поддержку")).to_be_visible()
    # пассажиру группа водителей не показывается
    pas.reload()
    expect(pas.get_by_role("button", name="Общая группа")).to_be_visible(timeout=10000)
    expect(pas.get_by_role("button", name="Группа водителей")).to_have_count(0)
    # Конфиденциальность
    pas.get_by_role("link", name="Профиль").click()
    pas.get_by_role("link", name="Конфиденциальность").click()
    expect(pas.get_by_text("Кто что видит")).to_be_visible()
    shot(pas, "16_privacy")

    # Тёмная тема из профиля
    drv.get_by_role("link", name="Профиль").click()
    drv.get_by_label("Тема").select_option("dark")
    drv.get_by_role("button", name="Готово").click()
    expect(drv.locator("body.dark")).to_have_count(1)
    shot(drv, "14_dark_route")

    br.close()

print("JS errors:", errors or "none")
print("E2E OK")
