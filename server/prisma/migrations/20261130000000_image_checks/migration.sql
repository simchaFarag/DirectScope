-- Automatic check of site photos by a vision model on RunPod: defects, site issues (mess, safety), fit to the stage.
CREATE TABLE `ImageCheck` (
    `path` VARCHAR(255) NOT NULL,
    `status` ENUM('pending', 'done', 'failed') NOT NULL DEFAULT 'pending',
    `stage` VARCHAR(120) NULL,
    `context` VARCHAR(300) NULL,
    `findings` JSON NULL,
    `attempts` INTEGER NOT NULL DEFAULT 0,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `ImageCheck_status_idx`(`status`),
    PRIMARY KEY (`path`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
