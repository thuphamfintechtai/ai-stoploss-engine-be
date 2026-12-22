-- Migration 018: orders.order_type đủ dài cho 'MANUAL_RECORD' (13 ký tự)
-- 006 tạo cột VARCHAR(10), 007 thêm giá trị 'MANUAL_RECORD' vào CHECK nhưng không nới cột,
-- nên trên database dựng từ các file này, ghi nhận lệnh mua và đóng vị thế đều lỗi
-- "value too long for type character varying(10)".
-- Chỉ nới độ dài, không đổi dữ liệu. Chạy lại nhiều lần không sao.
ALTER TABLE financial.orders ALTER COLUMN order_type TYPE VARCHAR(20);
