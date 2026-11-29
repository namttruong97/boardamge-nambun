# boardamge-nambun — Dịch PDF Tiếng Anh → Tiếng Việt (Giữ Nguyên Layout & Màu Sắc)

Web tool cho phép người dùng upload file PDF tiếng Anh và dịch sang tiếng Việt trong khi **giữ nguyên bố cục, màu chữ, màu nền, bảng biểu và hình ảnh** của tài liệu gốc.

## Tính năng chính

- **Giữ nguyên layout & màu sắc**: Sử dụng PyMuPDF để trích xuất chính xác tọa độ, kích thước chữ, màu chữ (RGB), kiểu chữ (đậm/nghiêng) và căn lề; xóa chữ gốc bằng redaction không làm mất màu nền/hình ảnh/đường kẻ, sau đó chèn chữ tiếng Việt với font **Noto Sans** (hỗ trợ đầy đủ dấu tiếng Việt) và tự động co giãn cỡ chữ nếu tiếng Việt dài hơn tiếng Anh.
- **Đa dạng công cụ dịch**:
  - **Google Translate** (miễn phí, chạy ngay không cần API key).
  - **Google Gemini** (`gemini-2.5-flash` hoặc tuỳ chọn, cần API key).
  - **OpenAI GPT** (`gpt-4o-mini` hoặc tuỳ chọn, cần API key).
- **Giao diện web trực quan**: Kéo thả file PDF, theo dõi tiến trình dịch theo từng trang, xem đối chiếu song song **Bản gốc vs Bản dịch** ngay trên trình duyệt và tải xuống file `_vi.pdf`.

## Cài đặt & Chạy

```bash
# 1. Tạo và kích hoạt môi trường ảo
python3 -m venv .venv
source .venv/bin/activate

# 2. Cài đặt thư viện
pip install -r requirements.txt

# 3. Khởi động web server
uvicorn app:app --reload --port 8000
```

Sau đó mở trình duyệt tại: `http://localhost:8000`

## Chạy kiểm thử

```bash
pytest -v
```
