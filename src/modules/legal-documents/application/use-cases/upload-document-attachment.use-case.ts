import { Injectable, Inject, BadRequestException, NotFoundException, ForbiddenException } from '@nestjs/common';
import * as attachmentRepoInterface from '../../domain/repositories/document-attachment.repository.interface.js';
import * as docRepoInterface from '../../domain/repositories/legal-document.repository.interface.js';
import { canAccessModule } from '../../../../core/utils/division-helper.util.js';
import { decodeOriginalFilename } from '../../../../core/utils/file-upload.util.js';
import { compressUploadedPdfIfNeeded } from '../../../../core/utils/pdf-compression.util.js';
import { SystemModule } from '../../../../core/constants/division.constant.js';

@Injectable()
export class UploadDocumentAttachmentUseCase {
    constructor(
        @Inject(attachmentRepoInterface.DOCUMENT_ATTACHMENT_REPOSITORY)
        private readonly attachmentRepo: attachmentRepoInterface.IDocumentAttachmentRepository,
        @Inject(docRepoInterface.LEGAL_DOCUMENT_REPOSITORY)
        private readonly legalDocRepo: docRepoInterface.ILegalDocumentRepository,
    ) { }

    async execute(legalDocumentId: string, file: Express.Multer.File, user: any) {
        const isObjectUser = typeof user === 'object' && user !== null;
        if (isObjectUser) {
            if (!canAccessModule(user, SystemModule.LEGAL_DOCUMENTS, 'canUpload')) {
                throw new ForbiddenException('ທ່ານບໍ່ມີສິດອັບໂຫຼດໄຟລ໌ແນບນິຕິກຳ');
            }
        }
        const userId = isObjectUser ? user.userId : user;

        if (!file) {
            throw new BadRequestException('ກະລຸນາເລືອກໄຟລ໌');
        }

        const document = await this.legalDocRepo.findById(legalDocumentId);
        if (!document) {
            throw new NotFoundException('ບໍ່ພົບຂໍ້ມູນນິຕິກຳ');
        }

        await compressUploadedPdfIfNeeded(file);

        const attachment = await this.attachmentRepo.createAttachment({
            legalDocumentId,
            fileName: decodeOriginalFilename(file.originalname),
            fileUrl: file.path,
            fileType: file.mimetype,
            fileSize: file.size,
            uploadedById: userId,
        });

        return {
            message: 'ອັບໂຫຼດໄຟລ໌ແນບສຳເລັດ',
            data: attachment,
        };
    }
}
