# Sơ đồ UML

Năm sơ đồ bắt buộc của đề bài, vẽ bằng PlantUML. Nguồn là các tệp `.puml`; bản xuất PNG và SVG nằm trong `img/`. Bản vẽ draw.io tương ứng nằm trong `drawio/` (mở bằng app.diagrams.net hoặc draw.io desktop, rồi File > Export as > PNG).

| # | Sơ đồ | Nguồn | Ảnh |
|---|---|---|---|
| 1 | Chức năng / use case | `01-chuc-nang.puml` | `img/01-chuc-nang.png` |
| 2 | Kiến trúc / triển khai | `02-kien-truc.puml` | `img/02-kien-truc.png` |
| 3 | Trình tự dữ liệu | `03-trinh-tu-du-lieu.puml` | `img/03-trinh-tu-du-lieu.png` |
| 4 | Trình tự lệnh | `04-trinh-tu-lenh.puml` | `img/04-trinh-tu-lenh.png` |
| 5 | FSM máy bơm | `05-fsm-bom.puml` | `img/05-fsm-bom.png` |
| phụ | Luật thông gió tự động | `06-luat-thong-gio.puml` | `img/06-luat-thong-gio.png` |

Mỗi sơ đồ khớp mã nguồn: vai và quyền ở `app/auth.js`, luật ở `app/rules.js`, vòng lệnh ở `app/server.js`, FSM bơm ở `updatePumpFSM()` trong `firmware/src/main.cpp`. Khi sửa mã thì sửa lại sơ đồ.

## Vẽ lại

Cần Java và `plantuml.jar` (tải từ trang phát hành của PlantUML):

```sh
cd docs/uml
java -Dfile.encoding=UTF-8 -jar plantuml.jar -charset UTF-8 -tpng -o img *.puml
java -Dfile.encoding=UTF-8 -jar plantuml.jar -charset UTF-8 -tsvg -o img *.puml
```
