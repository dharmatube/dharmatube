[English](README.md) · [Español](README.es.md) · [Português](README.pt.md) · [Français](README.fr.md) · [Русский](README.ru.md) · [العربية](README.ar.md)&lrm; · [हिन्दी](README.hi.md)<br>
[简体中文](README.zh.md) · [繁體中文](README.zh-Hant.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · **Tiếng Việt** · [ไทย](README.th.md) · [Bahasa Indonesia](README.id.md)

# DharmaTube

**Chọn lọc tinh hoa, phá bỏ rào cản thông tin và ngôn ngữ.**

DharmaTube (**https://dharmatube.tv**) gom các bài giảng Phật pháp trên YouTube, từ mọi truyền thống và bằng mọi ngôn ngữ, sắp xếp lại và dịch sang các ngôn ngữ khác, để bất kỳ ai muốn học Phật pháp đều tìm được những bài giảng đáng nghe, và hiểu được.

![Trang chủ DharmaTube](docs/screenshot.png)

## Xây theo đức tin của chính bạn

Chúng tôi công bố kiến trúc kỹ thuật và thiết kế của DharmaTube để bất kỳ ai cũng có thể xây một kho như vậy theo đức tin của chính mình. DharmaTube là kho đầu tiên. Kho của bạn có thể là JesusTube, hoặc một tube của riêng bạn.

Truyền thống nào cũng có những lời dạy đáng được giữ gìn và truyền lại: bài giảng, pháp thoại, khóa học, tụng kinh và thánh ca, lời cầu nguyện, được các cộng đồng ghi lại qua nhiều năm. Rất nhiều trong số đó đã có trên YouTube, nhưng nằm rải rác và chỉ đến được với người nói ngôn ngữ ấy. Ngay từ lúc này, các tôn giáo khác nhau, các tông phái khác nhau đều có thể để lại những tư liệu quý được bảo tồn và truyền lại cho thời đại sau.

Bạn nhận được cả một hệ thống đang chạy: danh sách kênh nối vào quy trình xử lý, trang web chạy trên Cloudflare, tìm kiếm theo ý nghĩa, tiêu đề và phụ đề dịch sang ngôn ngữ của người đọc, người tuyển chọn AI trả lời có dẫn nguồn, quyền truy cập cho các AI agent, và các giới hạn giữ cho chi phí nhỏ. Bạn mang đến điều chỉ truyền thống của bạn mới có: các kênh của nó, điều gì nên và không nên đưa vào, các tông phái và thuật ngữ của nó, và một cái tên của riêng mình. Hiện nay việc này chưa phải chỉ đổi một thiết lập là xong: một số thuật ngữ Phật giáo của DharmaTube vẫn được viết trong mã nguồn. [`docs/BUILD-YOUR-OWN.md`](docs/BUILD-YOUR-OWN.md) (tiếng Anh) liệt kê mọi tệp cần đổi, theo thứ tự, và có thể bắt đầu nhỏ đến mức nào.

Các tube đã xây trên nền này:

- **DharmaTube** (https://dharmatube.tv): lời dạy Phật giáo, qua mọi truyền thống và ngôn ngữ.

Nếu bạn đang xây một kho, hãy mở issue "I am building a tube". Khi kho lên mạng, chúng tôi sẽ thêm vào đây.

## Vì sao chúng tôi làm DharmaTube

Chưa bao giờ các bài giảng Phật pháp lại nhiều và gần như hôm nay. Trên YouTube có hơn một triệu bài, từ mọi truyền thống và bằng mọi ngôn ngữ. Nhưng với người muốn học, chúng nằm rải rác khắp nơi: bài giảng hay bị thuật toán đề xuất vùi lấp, và một vị thiền sư Miến Điện hay một vị khenpo Tây Tạng giảng hay đến đâu thì người không biết ngôn ngữ ấy cũng không nghe được.

Chúng tôi muốn bất kỳ ai muốn học Phật pháp, dù nói ngôn ngữ nào và bắt đầu từ truyền thống nào, đều tìm được những bài giảng thật sự đáng nghe, và hiểu được. DharmaTube không tự giảng pháp, cũng không nói thay cho vị thầy nào. Việc chúng tôi làm là tìm ra những lời dạy hay, sắp xếp lại, dịch ra, và đưa đến với người đang tìm học.

Về lâu dài, chúng tôi mong ngôn ngữ và tông phái không còn là rào cản khi học Phật: một người có thể nghe, bằng tiếng mẹ đẻ của mình, các vị thầy khắp thế giới giảng cùng một bộ kinh ra sao.

## Vì sao mở, và bình đẳng ở đây nghĩa là gì

Có hai lý do. Lý do thứ nhất là chính kho này: lời dạy thuộc về các vị thầy và cộng đồng đã giảng ra, và việc gom góp chúng lớn đến mức không một nhóm nào làm hết được. Vì vậy kho này được mở: mã nguồn, danh sách kênh, những câu hỏi quyết định kênh nào được đưa vào, và bảng thuật ngữ giữ cho tên và thuật ngữ thống nhất giữa các ngôn ngữ. Lý do thứ hai là cách xây nó thuộc về mọi người: bất kỳ đức tin nào cũng có thể dùng kiến trúc và thiết kế này để xây một kho của riêng mình.

Bình đẳng ở đây là bốn điều cụ thể:

- **Không công bố điểm số hay cấp bậc của kênh.** Một kênh hoặc có trong danh sách, hoặc không. Mỗi kênh trong danh sách được đặt vào một truyền thống, một tông phái và một loại nội dung. Một ngôi chùa nhỏ giảng bằng tiếng Miến Điện và một kênh lớn bằng tiếng Anh được xét theo cùng một tiêu chuẩn.
- **Nhiều ngôn ngữ bên nhau.** Các kênh trong danh sách giảng bằng hơn 40 ngôn ngữ, từ gần 60 quốc gia và vùng lãnh thổ. [`docs/LANGUAGES.md`](docs/LANGUAGES.md) liệt kê tất cả theo thứ tự chữ cái; một ngôn ngữ có hai kênh được ghi giống như một ngôn ngữ có tám trăm kênh.
- **Mỗi truyền thống bằng lời của chính mình.** Các tông phái được giới thiệu theo cách họ tự mô tả; những sự công nhận còn tranh cãi được nêu song song; chỗ nào các truyền thống giảng khác nhau thì AI nêu từng quan điểm kèm nguồn, không kết luận thay ai.
- **Của chung, cùng nhau vun đắp.** Danh sách lớn lên nhờ những người biết từng ngôn ngữ, từng truyền thống; điều gì ai thêm vào cũng mở cho mọi người như nhau.

Dù vậy, trang vẫn phải chọn bài giảng nào hiện trước trên một trang. Lựa chọn đó chủ yếu là về một bài giảng và người nghe: bài có trọn vẹn không, có đáng nghe lại không, có nên nghe trước không. Lượt xem không đóng vai trò gì, và không kênh nào được chiếm hết một danh sách. Trang web đang chạy còn dùng một giá trị làm việc cho mỗi kênh, không công bố, để đẩy nhẹ thứ tự. [`docs/STANDARD.md`](docs/STANDARD.md) (tiếng Anh) nói đó là gì, và một kho xây từ danh sách đã công bố đối xử với mọi kênh như nhau.

## Cùng tham gia

Không cần biết viết mã cũng giúp được.

- **Chăm sóc một ngôn ngữ bạn biết.** Đề xuất những kênh còn thiếu, kiểm tra các kênh đã có, sửa từ ngữ và tên gọi của ngôn ngữ ấy trong bảng thuật ngữ, xem lại phần chữ của trang bằng ngôn ngữ ấy. [`docs/LANGUAGES.md`](docs/LANGUAGES.md) có đủ mọi ngôn ngữ; mở một issue "Help with a language" và tên bạn sẽ được ghi trong [`CONTRIBUTORS.md`](CONTRIBUTORS.md) dưới ngôn ngữ đó. Một bản dịch trang này sang ngôn ngữ khác, hay một chỗ sửa cho bản dịch này, cũng đều được hoan nghênh, trong issue đó hoặc qua pull request.
- **Đề xuất một kênh**, nhất là ở ngôn ngữ hay truyền thống danh sách còn thiếu: một issue "Suggest a channel" với đường dẫn, ai điều hành kênh, và vì sao nên có.
- **Sửa bảng thuật ngữ**: thuật ngữ, tên kinh luận và tên các vị thầy trong từng ngôn ngữ ([`glossary/`](glossary)).
- **Chia sẻ bản chép lời mà bạn có quyền chia sẻ.** Nhiều bài giảng chưa có bản chép lời, và không có bản chép lời thì không có bản dịch. Đó là việc chính từ đây, làm lần lượt từng ngôn ngữ.
- **Báo lỗi**: nhãn hay bản dịch sai, video hay kênh không nên có, lỗi kỹ thuật.
- **Mã nguồn**: hoan nghênh pull request.

Cách làm từng việc có trong [`CONTRIBUTING.md`](CONTRIBUTING.md) (tiếng Anh). Chủ một kênh muốn rút kênh khỏi DharmaTube có thể viết về hello@dharmatube.tv. Vấn đề bảo mật cũng gửi về địa chỉ ấy, đừng mở issue.

## Giấy phép

Ai cũng có thể dùng, chỉnh sửa và vận hành DharmaTube cho bất kỳ mục đích nào; những gì họ thêm vào cũng mở cho mọi người như vậy. Vì thế mã nguồn theo AGPL-3.0-or-later ([`LICENSE`](LICENSE)), còn danh sách kênh, tiêu chuẩn và bảng thuật ngữ theo CC BY-SA 4.0 ([`LICENSE-DATA`](LICENSE-DATA)). Tên và biểu trưng DharmaTube không nằm trong giấy phép.

## Thêm nữa

Kho mã có gì, cách chạy trên máy mình, tự triển khai, chi phí và kiểm thử: xem [`README.md`](README.md) bản tiếng Anh. Muốn xây một kho cho đức tin khác: xem [`docs/BUILD-YOUR-OWN.md`](docs/BUILD-YOUR-OWN.md) (tiếng Anh). Trang web: https://dharmatube.tv

Trang này dịch từ bản tiếng Anh và còn là bản nháp; rất mong những ai đọc tiếng Việt góp ý sửa.
