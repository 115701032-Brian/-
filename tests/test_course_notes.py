import unittest

from scripts.fetch_courses import mine_note


class CourseNoteFactsTest(unittest.TestCase):
    def test_extracts_ta_days_and_periods_from_common_formats(self):
        examples = {
            "TA(四)EF隔週上課": ["四E", "四F"],
            "ta(三)CD": ["三C", "三D"],
            "TA課為周二E節": ["二E"],
            "(四)CD節為TA課": ["四C", "四D"],
            "討論課：星期五第C、D節": ["五C", "五D"],
            "實習課為五7": ["五7"],
            "實習課為三、C及五、78": ["三C", "五7", "五8"],
            "實習課為週一、A與週三、C": ["一A", "三C"],
            "實習課為周四,B和周五,EF": ["四B", "五E", "五F"],
            "實習課為二C或六G": ["二C", "六G"],
        }

        for note, expected in examples.items():
            with self.subTest(note=note):
                self.assertEqual(mine_note(note)["ta_slots"], expected)

    def test_marks_unresolved_lab_notes_without_inventing_a_time(self):
        self.assertEqual(mine_note("有 TA 討論課，請參考大綱"), {"ta_unknown": True})
        self.assertEqual(mine_note("TAICA 衛星課程"), {})


if __name__ == "__main__":
    unittest.main()
